//! The WebDAV mount of Files (`/dav/`, see `docs/files.md`); the routes
//! exist only while `[files] webdav` is on. Read-only.
//!
//! What is served is what the Files projection shows: `Inbox`, `Notes`,
//! `Events`, `Todos` and one folder for each ensemble, each holding a folder for every wave of
//! theirs that has files, then the account's own folders with their
//! files.
//!
//! WebDAV clients sign in with HTTP Basic: the user name is the account's
//! address, the password a personal access token with the `read` scope.
//! A bearer token works too. A session cookie does not: nothing a browser
//! does by itself reaches the mount. Neither token nor password is
//! logged.

use std::collections::HashMap;
use std::io::SeekFrom;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::{Request, State};
use axum::http::header::{self, HeaderValue};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Extension, Router};
use base64::Engine;
use bytes::{Bytes, BytesMut};
use dav_server::davpath::DavPath;
use dav_server::fs::{
    DavDirEntry, DavFile, DavMetaData, FsError, FsFuture, FsResult, FsStream, GuardedFileSystem,
    OpenOptions, ReadDirMeta,
};
use dav_server::{DavConfig, DavHandler, DavMethodSet};
use resonator_model::id::util::build_user_data_wavelet_id;
use resonator_model::id::{ParticipantId, WaveId, WaveletName};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::files_handlers::root_name;
use super::{AppState, Context, header_str};
use crate::auth::Identity;
use crate::auth::rate_limit::WindowLimiter;
use crate::files::tree::{
    self, ENSEMBLES_DOCUMENT, EnsembleInfo, FOLDERS_QUERY, FolderInfo, INBOX_QUERY,
};
use crate::files::{self, FileEntry};
use crate::planner::item::{FIELDS_DOC, read_item};
use crate::waveserver::WaveletProvider;

/// Where the mount is.
const PREFIX: &str = "/dav";
/// How long a listing is served again before it is read anew.
const FRESH: Duration = Duration::from_secs(20);
/// Listings kept; past that the old ones go.
const MAX_LISTINGS: usize = 2000;
/// Waves of a search looked at for one folder.
const MAX_SCANNED: usize = 500;
/// Folders of an account.
const MAX_FOLDERS: usize = 2000;
const PAGE: usize = 100;
/// Wrong sign-ins one client address may make in ten minutes.
const FAILURES_PER_TEN_MINUTES: u32 = 30;

/// What an entry of the tree is.
#[derive(Debug, Clone)]
enum Node {
    Root,
    /// The inbox or an ensemble: the waves a search finds.
    Auto(String),
    /// A wave of an automatic folder.
    Wave(WaveId),
    /// A folder of the account's own.
    Folder {
        id: String,
        wave_id: WaveId,
    },
    File(FileEntry),
}

impl Node {
    /// What the listing of a folder is kept under.
    fn key(&self) -> String {
        match self {
            Node::Root => "/".to_owned(),
            Node::Auto(query) => format!("a:{query}"),
            Node::Wave(wave_id) => format!("w:{wave_id}"),
            Node::Folder { id, .. } => format!("f:{id}"),
            Node::File(file) => format!("x:{}", file.id),
        }
    }
}

#[derive(Debug, Clone)]
struct Entry {
    name: String,
    node: Node,
    /// ms; 0 if not known.
    modified: i64,
}

type Listing = Arc<Vec<Entry>>;
/// What was read, by key, with when it was read.
type Kept<K, V> = Arc<Mutex<HashMap<K, (Instant, V)>>>;

/// The file system the mount serves, for the account of each request.
#[derive(Clone)]
struct FilesFs {
    state: AppState,
    listings: Kept<(String, String), Listing>,
    folders: Kept<String, Arc<Vec<FolderInfo>>>,
}

fn failed<E: std::fmt::Display>(error: E) -> FsError {
    tracing::warn!(%error, "the files mount could not read");
    FsError::GeneralFailure
}

fn names(entries: Vec<Entry>) -> Vec<Entry> {
    let unique = tree::unique_names(entries.iter().map(|entry| entry.name.clone()).collect());
    entries
        .into_iter()
        .zip(unique)
        .map(|(entry, name)| Entry { name, ..entry })
        .collect()
}

fn by_name(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then(a.cmp(b))
}

impl FilesFs {
    fn new(state: AppState) -> Self {
        FilesFs {
            state,
            listings: Arc::default(),
            folders: Arc::default(),
        }
    }

    /// The snapshot of a wavelet the account may read; `None` if it may
    /// not or there is none.
    async fn snapshot(
        &self,
        who: &ParticipantId,
        name: &WaveletName,
    ) -> FsResult<Option<resonator_model::data::WaveletData>> {
        if !self
            .state
            .frontend
            .check_access(who, name)
            .await
            .map_err(failed)?
        {
            return Ok(None);
        }
        Ok(self
            .state
            .server
            .get_snapshot(name)
            .await
            .map_err(failed)?
            .map(|committed| committed.snapshot))
    }

    /// The account's own wavelet of a wave: where it keeps what is its
    /// alone.
    async fn own_wavelet(
        &self,
        who: &ParticipantId,
        wave_id: &WaveId,
    ) -> FsResult<Option<resonator_model::data::WaveletData>> {
        let Ok(wavelet_id) = build_user_data_wavelet_id(who) else {
            return Ok(None);
        };
        self.snapshot(who, &WaveletName::of(wave_id.clone(), wavelet_id))
            .await
    }

    /// The waves a search finds for the account, a bounded number.
    async fn found(
        &self,
        who: &ParticipantId,
        query: &str,
        most: usize,
    ) -> FsResult<Vec<resonator_model::digest::Digest>> {
        let mut out = Vec::new();
        while out.len() < most {
            let page = PAGE.min(most - out.len());
            let result = self
                .state
                .search
                .search_as(who, query, out.len(), page, false)
                .await
                .map_err(failed)?;
            let found = result.digests.len();
            out.extend(result.digests);
            if found < page {
                break;
            }
        }
        Ok(out)
    }

    /// The account's folders, each with the folder it sits under.
    async fn folders(&self, who: &ParticipantId) -> FsResult<Arc<Vec<FolderInfo>>> {
        let key = who.address().to_owned();
        if let Some((at, folders)) = self
            .folders
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            && at.elapsed() < FRESH
        {
            return Ok(Arc::clone(folders));
        }
        let mut folders = Vec::new();
        for digest in self.found(who, FOLDERS_QUERY, MAX_FOLDERS).await? {
            let Some(name) = root_name(&digest.wave_id) else {
                continue;
            };
            let Some(root) = self.snapshot(who, &name).await? else {
                continue;
            };
            let Some(item) = read_item(&root).filter(|item| item.folder) else {
                continue;
            };
            let own = self.own_wavelet(who, &digest.wave_id).await?;
            let parent = tree::read_parent(
                own.as_ref()
                    .and_then(|own| own.document(FIELDS_DOC))
                    .map(|doc| doc.content()),
            );
            folders.push(FolderInfo {
                id: item.id,
                wave_id: digest.wave_id,
                name: item.title,
                parent,
                modified: root.last_modified_time(),
            });
        }
        tree::settle_parents(&mut folders);
        let folders = Arc::new(folders);
        let mut kept = self.folders.lock().unwrap_or_else(|e| e.into_inner());
        if kept.len() >= MAX_LISTINGS {
            kept.clear();
        }
        kept.insert(key, (Instant::now(), Arc::clone(&folders)));
        Ok(folders)
    }

    /// The account's ensembles, from its settings wave.
    async fn ensembles(&self, who: &ParticipantId) -> FsResult<Vec<EnsembleInfo>> {
        let Ok(wave_id) = WaveId::of(who.domain(), &format!("settings+{}", who.address())) else {
            return Ok(Vec::new());
        };
        let own = self.own_wavelet(who, &wave_id).await?;
        Ok(own
            .as_ref()
            .and_then(|own| own.document(ENSEMBLES_DOCUMENT))
            .map(|doc| tree::read_ensembles(doc.content()))
            .unwrap_or_default())
    }

    /// The files of a wave as entries.
    async fn files_of(&self, who: &ParticipantId, wave_id: &WaveId) -> FsResult<Vec<Entry>> {
        let Some(name) = root_name(wave_id) else {
            return Ok(Vec::new());
        };
        let Some(root) = self.snapshot(who, &name).await? else {
            return Ok(Vec::new());
        };
        let files = files::of_wavelet(&self.state.attachments, &root)
            .await
            .map_err(failed)?;
        Ok(files
            .into_iter()
            .map(|file| Entry {
                name: tree::safe_name(&file.name, "file"),
                modified: file.created_at,
                node: Node::File(file),
            })
            .collect())
    }

    fn folder_entries(folders: &[FolderInfo], parent: Option<&str>) -> Vec<Entry> {
        let mut inside: Vec<Entry> = folders
            .iter()
            .filter(|folder| folder.parent.as_deref() == parent)
            .map(|folder| Entry {
                name: tree::safe_name(&folder.name, "Untitled folder"),
                node: Node::Folder {
                    id: folder.id.clone(),
                    wave_id: folder.wave_id.clone(),
                },
                modified: folder.modified,
            })
            .collect();
        inside.sort_by(|a, b| by_name(&a.name, &b.name));
        inside
    }

    async fn read(&self, who: &ParticipantId, node: &Node) -> FsResult<Vec<Entry>> {
        match node {
            Node::File(_) => Err(FsError::Forbidden),
            Node::Root => {
                let mut entries = vec![Entry {
                    name: "Inbox".to_owned(),
                    node: Node::Auto(INBOX_QUERY.to_owned()),
                    modified: 0,
                }];
                for (name, query) in tree::KIND_FOLDERS {
                    entries.push(Entry {
                        name: name.to_owned(),
                        node: Node::Auto(query.to_owned()),
                        modified: 0,
                    });
                }
                for ensemble in self.ensembles(who).await? {
                    entries.push(Entry {
                        name: tree::safe_name(&ensemble.name, "Ensemble"),
                        node: Node::Auto(tree::ensemble_query(&ensemble)),
                        modified: 0,
                    });
                }
                entries.extend(Self::folder_entries(&self.folders(who).await?, None));
                Ok(names(entries))
            }
            Node::Auto(query) => {
                let mut entries = Vec::new();
                for digest in self.found(who, query, MAX_SCANNED).await? {
                    let files = self.files_of(who, &digest.wave_id).await?;
                    if files.is_empty() {
                        continue;
                    }
                    let node = Node::Wave(digest.wave_id.clone());
                    // Listed on the way: kept for when the wave is opened.
                    self.keep(who, &node, Arc::new(names(files)));
                    entries.push(Entry {
                        name: tree::safe_name(&digest.title, "(no title)"),
                        node,
                        modified: digest.last_modified.max(0),
                    });
                }
                Ok(names(entries))
            }
            Node::Wave(wave_id) => Ok(names(self.files_of(who, wave_id).await?)),
            Node::Folder { id, wave_id } => {
                let mut entries = Self::folder_entries(&self.folders(who).await?, Some(id));
                entries.extend(self.files_of(who, wave_id).await?);
                Ok(names(entries))
            }
        }
    }

    fn keep(&self, who: &ParticipantId, node: &Node, listing: Listing) {
        let mut kept = self.listings.lock().unwrap_or_else(|e| e.into_inner());
        if kept.len() >= MAX_LISTINGS {
            kept.retain(|_, (at, _)| at.elapsed() < FRESH);
            if kept.len() >= MAX_LISTINGS {
                kept.clear();
            }
        }
        kept.insert(
            (who.address().to_owned(), node.key()),
            (Instant::now(), listing),
        );
    }

    /// What a folder holds, read anew when the last reading is old.
    async fn list(&self, who: &ParticipantId, node: &Node) -> FsResult<Listing> {
        let key = (who.address().to_owned(), node.key());
        if let Some((at, listing)) = self
            .listings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key)
            && at.elapsed() < FRESH
        {
            return Ok(Arc::clone(listing));
        }
        let listing = Arc::new(self.read(who, node).await?);
        self.keep(who, node, Arc::clone(&listing));
        Ok(listing)
    }

    /// The entry a path names, going down from the top.
    async fn resolve(&self, who: &ParticipantId, path: &DavPath) -> FsResult<Entry> {
        let mut entry = Entry {
            name: String::new(),
            node: Node::Root,
            modified: 0,
        };
        for segment in path.as_bytes().split(|byte| *byte == b'/') {
            if segment.is_empty() {
                continue;
            }
            let Ok(segment) = std::str::from_utf8(segment) else {
                return Err(FsError::NotFound);
            };
            if matches!(entry.node, Node::File(_)) {
                return Err(FsError::NotFound);
            }
            let listing = self.list(who, &entry.node).await?;
            entry = listing
                .iter()
                .find(|inside| inside.name == segment)
                .cloned()
                .ok_or(FsError::NotFound)?;
        }
        Ok(entry)
    }
}

#[derive(Debug, Clone)]
struct Meta {
    len: u64,
    modified: SystemTime,
    dir: bool,
    etag: Option<String>,
}

impl Meta {
    fn of(entry: &Entry) -> Meta {
        let modified = if entry.modified > 0 {
            UNIX_EPOCH + Duration::from_millis(entry.modified.unsigned_abs())
        } else {
            UNIX_EPOCH
        };
        match &entry.node {
            Node::File(file) => Meta {
                len: file.size,
                modified,
                dir: false,
                etag: Some(file.etag.trim_matches('"').to_owned()),
            },
            _ => Meta {
                len: 0,
                modified,
                dir: true,
                etag: None,
            },
        }
    }
}

impl DavMetaData for Meta {
    fn len(&self) -> u64 {
        self.len
    }
    fn modified(&self) -> FsResult<SystemTime> {
        Ok(self.modified)
    }
    fn is_dir(&self) -> bool {
        self.dir
    }
    fn is_symlink(&self) -> bool {
        false
    }
    fn etag(&self) -> Option<String> {
        self.etag.clone()
    }
    fn created(&self) -> FsResult<SystemTime> {
        Ok(self.modified)
    }
}

struct Listed {
    name: String,
    meta: Meta,
}

impl DavDirEntry for Listed {
    fn name(&self) -> Vec<u8> {
        self.name.clone().into_bytes()
    }
    fn metadata(&'_ self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        let meta: Box<dyn DavMetaData> = Box::new(self.meta.clone());
        Box::pin(std::future::ready(Ok(meta)))
    }
}

/// An attachment open for reading.
#[derive(Debug)]
struct Opened {
    file: tokio::fs::File,
    meta: Meta,
}

impl DavFile for Opened {
    fn metadata(&'_ mut self) -> FsFuture<'_, Box<dyn DavMetaData>> {
        let meta: Box<dyn DavMetaData> = Box::new(self.meta.clone());
        Box::pin(std::future::ready(Ok(meta)))
    }
    fn write_buf(&'_ mut self, _buf: Box<dyn bytes::Buf + Send>) -> FsFuture<'_, ()> {
        Box::pin(std::future::ready(Err(FsError::Forbidden)))
    }
    fn write_bytes(&'_ mut self, _buf: Bytes) -> FsFuture<'_, ()> {
        Box::pin(std::future::ready(Err(FsError::Forbidden)))
    }
    fn read_bytes(&'_ mut self, count: usize) -> FsFuture<'_, Bytes> {
        Box::pin(async move {
            let mut buffer = BytesMut::with_capacity(count);
            while buffer.len() < count {
                let mut limited = (&mut self.file).take((count - buffer.len()) as u64);
                if limited.read_buf(&mut buffer).await.map_err(failed)? == 0 {
                    break;
                }
            }
            Ok(buffer.freeze())
        })
    }
    fn seek(&'_ mut self, pos: SeekFrom) -> FsFuture<'_, u64> {
        Box::pin(async move { self.file.seek(pos).await.map_err(failed) })
    }
    fn flush(&'_ mut self) -> FsFuture<'_, ()> {
        Box::pin(std::future::ready(Ok(())))
    }
}

impl GuardedFileSystem<ParticipantId> for FilesFs {
    fn open<'a>(
        &'a self,
        path: &'a DavPath,
        options: OpenOptions,
        who: &'a ParticipantId,
    ) -> FsFuture<'a, Box<dyn DavFile>> {
        Box::pin(async move {
            if options.write || options.append || options.truncate || options.create {
                return Err(FsError::Forbidden);
            }
            let entry = self.resolve(who, path).await?;
            let Node::File(file) = &entry.node else {
                return Err(FsError::Forbidden);
            };
            let (opened, _) = self
                .state
                .attachments
                .open_file(&file.id)
                .await
                .map_err(failed)?
                .ok_or(FsError::NotFound)?;
            let open: Box<dyn DavFile> = Box::new(Opened {
                file: opened,
                meta: Meta::of(&entry),
            });
            Ok(open)
        })
    }

    fn read_dir<'a>(
        &'a self,
        path: &'a DavPath,
        _meta: ReadDirMeta,
        who: &'a ParticipantId,
    ) -> FsFuture<'a, FsStream<Box<dyn DavDirEntry>>> {
        Box::pin(async move {
            let entry = self.resolve(who, path).await?;
            if matches!(entry.node, Node::File(_)) {
                return Err(FsError::Forbidden);
            }
            let listing = self.list(who, &entry.node).await?;
            let entries: Vec<FsResult<Box<dyn DavDirEntry>>> = listing
                .iter()
                .map(|inside| {
                    let listed: Box<dyn DavDirEntry> = Box::new(Listed {
                        name: inside.name.clone(),
                        meta: Meta::of(inside),
                    });
                    Ok(listed)
                })
                .collect();
            let stream: FsStream<Box<dyn DavDirEntry>> =
                Box::pin(futures_util::stream::iter(entries));
            Ok(stream)
        })
    }

    fn metadata<'a>(
        &'a self,
        path: &'a DavPath,
        who: &'a ParticipantId,
    ) -> FsFuture<'a, Box<dyn DavMetaData>> {
        Box::pin(async move {
            let entry = self.resolve(who, path).await?;
            let meta: Box<dyn DavMetaData> = Box::new(Meta::of(&entry));
            Ok(meta)
        })
    }

    fn symlink_metadata<'a>(
        &'a self,
        path: &'a DavPath,
        who: &'a ParticipantId,
    ) -> FsFuture<'a, Box<dyn DavMetaData>> {
        self.metadata(path, who)
    }
}

/// What the routes of the mount share.
struct Dav {
    handler: DavHandler<ParticipantId>,
    /// Wrong sign-ins, per client address.
    failures: Mutex<WindowLimiter>,
}

/// The routes; merged into the server's only when the mount is on.
pub(super) fn routes(state: &AppState) -> Router<AppState> {
    let handler = DavConfig::new()
        .filesystem(Box::new(FilesFs::new(state.clone())))
        .strip_prefix(PREFIX)
        .methods(DavMethodSet::WEBDAV_RO)
        .build_handler();
    let dav = Arc::new(Dav {
        handler,
        failures: Mutex::new(WindowLimiter::new(FAILURES_PER_TEN_MINUTES, 10 * 60 * 1000)),
    });
    Router::new()
        .route(PREFIX, any(serve))
        .route("/dav/", any(serve))
        .route("/dav/{*path}", any(serve))
        .layer(Extension(dav))
}

/// The user name and the password of `Authorization: Basic`.
fn basic(headers: &HeaderMap) -> Option<(String, String)> {
    let value = header_str(headers, header::AUTHORIZATION)?;
    let (scheme, encoded) = value.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("basic") {
        return None;
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .ok()?;
    let text = String::from_utf8(decoded).ok()?;
    let (user, password) = text.split_once(':')?;
    Some((user.to_owned(), password.to_owned()))
}

/// Whether a Basic user name is the account of the token: its address,
/// or the part before the `@`, without regard to case.
fn names_account(user: &str, identity: &Identity) -> bool {
    let address = identity.participant.address();
    let user = user.trim();
    user.eq_ignore_ascii_case(address)
        || address
            .split_once('@')
            .is_some_and(|(name, _)| user.eq_ignore_ascii_case(name))
}

fn unauthorized() -> Response {
    let mut response = StatusCode::UNAUTHORIZED.into_response();
    response.headers_mut().insert(
        header::WWW_AUTHENTICATE,
        HeaderValue::from_static("Basic realm=\"Resonator files\", charset=\"UTF-8\""),
    );
    response
}

/// Any request under `/dav`.
async fn serve(
    State(state): State<AppState>,
    Extension(dav): Extension<Arc<Dav>>,
    context: Context,
    request: Request,
) -> Response {
    // A bearer token was checked on the way in; a session cookie is not
    // taken here.
    let mut identity = context
        .identity
        .clone()
        .filter(|identity| !identity.is_session());
    if identity.is_none()
        && let Some((user, password)) = basic(request.headers())
    {
        match state.auth.authenticate_bearer(&password).await {
            Ok(found) => identity = found.filter(|identity| names_account(&user, identity)),
            Err(error) => return super::internal_error(error),
        }
        if identity.is_none() {
            let now = state.auth.clock().now_millis();
            let limited = dav
                .failures
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .acquire(&context.client.to_string(), now);
            if limited.is_err() {
                return StatusCode::TOO_MANY_REQUESTS.into_response();
            }
        }
    }
    let Some(identity) = identity else {
        // Clients ask what the server can do before they sign in.
        if request.method() == Method::OPTIONS {
            return (
                [
                    (header::HeaderName::from_static("dav"), "1"),
                    (header::ALLOW, "OPTIONS, GET, HEAD, PROPFIND"),
                    (header::HeaderName::from_static("ms-author-via"), "DAV"),
                ],
                StatusCode::OK,
            )
                .into_response();
        }
        return unauthorized();
    };
    if !identity.can_read() {
        return super::failure(
            StatusCode::FORBIDDEN,
            "The access token lacks the read scope",
        );
    }
    let get = request.method() == Method::GET;
    let principal = identity.participant.address().to_owned();
    let response = dav
        .handler
        .handle_guarded(request, principal, identity.participant)
        .await;
    let mut response = response.map(axum::body::Body::new);
    // As for attachments: what a browser is given from here is a file to
    // keep, never a page of this server.
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    if get {
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_static("attachment"),
        );
    }
    response
}
