//! Edge cases of the events not in the original: reactions, title, tags,
//! contributors, submitted blips and capability filters.

mod common;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use common::*;
use resonator_model::data::WaveletData as ModelWaveletData;
use resonator_model::doc::DocView;
use resonator_model::docop::DocOpBuilder;
use resonator_model::id::{ParticipantId, WaveletName};
use resonator_model::operation::{
    BlipOperation, TransformedWaveletDelta, UpdateContributorMethod, WaveletDelta,
    WaveletOperation, WaveletOperationContext,
};
use resonator_model::version::{HashedVersion, HashedVersionFactory};
use resonator_robots::api::*;
use resonator_robots::convert::EventDataConverter;
use resonator_robots::events::*;
use resonator_robots::ops::{OperationExecutor, Registry};
use resonator_server::reactions::{self, Reactions};
use resonator_server::waveserver::WaveletProvider;
use tokio::sync::Semaphore;

const ROBOT: &str = "robot@example.com";
const PROXY: &str = "robot+proxy@example.com";
const WATCHER: &str = "watcher@example.com";

fn robot() -> ParticipantId {
    participant(ROBOT)
}

fn carol() -> ParticipantId {
    participant("carol@example.com")
}

struct Wave {
    wave_id: String,
    wavelet_id: String,
    root_blip: String,
    name: WaveletName,
}

async fn new_wave(executor: &OperationExecutor, creator: &ParticipantId, others: &[&str]) -> Wave {
    let (wave_id, wavelet_id, root_blip, name) = create_wave(executor, creator, others).await;
    Wave {
        wave_id,
        wavelet_id,
        root_blip,
        name,
    }
}

impl Wave {
    fn op(&self, operation: OperationType, id: &str) -> OperationRequest {
        OperationRequest::for_wavelet(operation, id, &self.wave_id, &self.wavelet_id)
    }

    fn add(&self, address: &str) -> OperationRequest {
        self.op(OperationType::WaveletAddParticipantNewsyntax, "add")
            .with(ParamsProperty::ParticipantId, address)
    }

    fn remove(&self, address: &str) -> OperationRequest {
        self.op(OperationType::WaveletRemoveParticipantNewsyntax, "remove")
            .with(ParamsProperty::ParticipantId, address)
    }

    fn append(&self, content: &str) -> OperationRequest {
        self.op(OperationType::WaveletAppendBlip, "append").with(
            ParamsProperty::BlipData,
            new_blip_data(&self.wave_id, &self.wavelet_id, "TBD_new", content),
        )
    }

    fn insert(&self, blip_id: &str, text: &str) -> OperationRequest {
        self.op(OperationType::DocumentModify, "insert")
            .with(ParamsProperty::BlipId, blip_id)
            .with(
                ParamsProperty::ModifyAction,
                DocumentModifyAction::with_values(ModifyHow::InsertAfter, [text]),
            )
    }

    fn delete(&self, blip_id: &str) -> OperationRequest {
        self.op(OperationType::BlipDelete, "delete")
            .with(ParamsProperty::BlipId, blip_id)
    }

    fn tag(&self, name: &str, remove: bool) -> OperationRequest {
        let op = self
            .op(OperationType::WaveletModifyTag, "tag")
            .with(ParamsProperty::Name, name);
        if remove {
            op.with(ParamsProperty::ModifyHow, "remove")
        } else {
            op
        }
    }

    fn title(&self, title: &str) -> OperationRequest {
        self.op(OperationType::WaveletSetTitle, "title")
            .with(ParamsProperty::WaveletTitle, title)
    }
}

async fn run(
    executor: &OperationExecutor,
    actor: &ParticipantId,
    requests: Vec<OperationRequest>,
) -> Vec<JsonRpcResponse> {
    let result = executor
        .execute_detailed(actor, Registry::DataApi, &requests, None)
        .await;
    for response in &result.responses {
        assert!(!response.is_error(), "{response:?}");
    }
    assert!(result.all_submitted(), "{:?}", result.submissions);
    result.responses
}

/// Appends a blip as `actor` and returns its id.
async fn append(
    executor: &OperationExecutor,
    actor: &ParticipantId,
    wave: &Wave,
    text: &str,
) -> String {
    let responses = run(executor, actor, vec![wave.append(text)]).await;
    responses[0].typed(ParamsProperty::NewBlipId).unwrap()
}

async fn snapshot(fixture: &Fixture, name: &WaveletName) -> ModelWaveletData {
    fixture
        .server
        .get_snapshot(name)
        .await
        .unwrap()
        .unwrap()
        .snapshot
}

async fn version(fixture: &Fixture, name: &WaveletName) -> HashedVersion {
    snapshot(fixture, name).await.hashed_version().clone()
}

async fn deltas_since(
    fixture: &Fixture,
    name: &WaveletName,
    from: &HashedVersion,
) -> Vec<TransformedWaveletDelta> {
    let to = version(fixture, name).await;
    if *from == to {
        return Vec::new();
    }
    fixture.server.get_history(name, from, &to).await.unwrap()
}

async fn wavelet_and_deltas(
    fixture: &Fixture,
    name: &WaveletName,
    from: &HashedVersion,
) -> WaveletAndDeltas {
    let after = snapshot(fixture, name).await;
    WaveletAndDeltas::create(&after, deltas_since(fixture, name, from).await).unwrap()
}

async fn events_for(
    fixture: &Fixture,
    wave: &Wave,
    from: &HashedVersion,
    robot: &str,
    capabilities: &BTreeMap<EventType, Capability>,
) -> EventMessageBundle {
    let wavelet_and_deltas = wavelet_and_deltas(fixture, &wave.name, from).await;
    EventGenerator::new(RobotName::from_address(robot).unwrap())
        .generate(
            wavelet_and_deltas.snapshot_before_deltas(),
            wavelet_and_deltas.deltas(),
            capabilities,
            EventDataConverter::V22,
        )
        .unwrap()
        .bundle
}

/// As the dispatcher generates them for a robot that asks for
/// contributors: with the earlier contributors found in the history.
async fn events_with_contributors(
    fixture: &Fixture,
    wave: &Wave,
    from: &HashedVersion,
    capabilities: &BTreeMap<EventType, Capability>,
) -> EventMessageBundle {
    let mut wavelet_and_deltas = wavelet_and_deltas(fixture, &wave.name, from).await;
    let zero = HashedVersionFactory::create_version_zero(&wave.name);
    let earlier = if from.version() == 0 {
        Vec::new()
    } else {
        fixture
            .server
            .get_history(&wave.name, &zero, from)
            .await
            .unwrap()
    };
    wavelet_and_deltas.restore_contributors(&earlier);
    EventGenerator::new(RobotName::from_address(ROBOT).unwrap())
        .generate(
            wavelet_and_deltas.snapshot_before_deltas(),
            wavelet_and_deltas.deltas(),
            capabilities,
            EventDataConverter::V22,
        )
        .unwrap()
        .bundle
}

fn types(bundle: &EventMessageBundle) -> Vec<EventType> {
    bundle.events.iter().map(Event::event_type).collect()
}

fn only(events: &[EventType]) -> BTreeMap<EventType, Capability> {
    events
        .iter()
        .map(|&event_type| (event_type, Capability::new(event_type)))
        .collect()
}

fn filtered(event_type: EventType, filter: &str) -> BTreeMap<EventType, Capability> {
    [(
        event_type,
        Capability::with_filter(event_type, Capability::DEFAULT_CONTEXTS.to_vec(), filter),
    )]
    .into_iter()
    .collect()
}

/// Submits one delta of raw operations as `author`; each operation is
/// made from its context.
async fn submit(
    fixture: &Fixture,
    name: &WaveletName,
    author: &ParticipantId,
    ops: Vec<Box<dyn Fn(WaveletOperationContext) -> WaveletOperation>>,
) {
    let target = version(fixture, name).await;
    let ops = ops
        .into_iter()
        .map(|make| make(WaveletOperationContext::new(author.clone(), 1_000_000, 1)))
        .collect();
    let delta = WaveletDelta::new(author.clone(), target, ops);
    fixture.server.submit_delta(name, &delta).await.unwrap();
}

async fn no_op(fixture: &Fixture, name: &WaveletName, author: &ParticipantId) {
    submit(
        fixture,
        name,
        author,
        vec![Box::new(WaveletOperation::no_op)],
    )
    .await;
}

/// A content operation that writes "x" at the start of a blip's body
/// with a contributor method.
fn write_x(
    size: usize,
    blip: &str,
    method: UpdateContributorMethod,
) -> Box<dyn Fn(WaveletOperationContext) -> WaveletOperation> {
    let blip = blip.to_owned();
    Box::new(move |context| {
        // <body><line/>|...: after the body start and the first line.
        let op = DocOpBuilder::new()
            .retain(3)
            .characters("x")
            .retain(size - 3)
            .build()
            .unwrap();
        WaveletOperation::blip(context, blip.clone(), BlipOperation::Content { op, method })
    })
}

fn doc_size(wavelet: &ModelWaveletData, blip: &str) -> usize {
    DocView::new(wavelet.document(blip).unwrap().content()).size()
}

// ---- The dispatcher ----

struct Setup {
    fixture: Fixture,
    executor: Arc<OperationExecutor>,
    dispatcher: RobotDispatcher,
    _handle: DispatcherHandle,
}

fn setup(options: DispatcherOptions) -> Setup {
    let fixture = Fixture::new();
    let executor = Arc::new(fixture.executor());
    let dispatcher = RobotDispatcher::new(executor.clone(), options);
    let handle = dispatcher.start();
    Setup {
        fixture,
        executor,
        dispatcher,
        _handle: handle,
    }
}

/// Records, optionally waits for a permit before answering, and answers
/// with what `reply` makes of the number of the delivery.
struct TestSink {
    deliveries: Mutex<Vec<EventDelivery>>,
    gate: Option<Arc<Semaphore>>,
    #[allow(clippy::type_complexity)]
    reply: Mutex<Option<Box<dyn Fn(usize, &EventDelivery) -> Vec<OperationRequest> + Send>>>,
}

impl TestSink {
    fn new(gate: Option<Arc<Semaphore>>) -> Arc<Self> {
        Arc::new(TestSink {
            deliveries: Mutex::new(Vec::new()),
            gate,
            reply: Mutex::new(None),
        })
    }

    fn deliveries(&self) -> Vec<EventDelivery> {
        self.deliveries.lock().unwrap().clone()
    }

    fn events(&self) -> Vec<Event> {
        self.deliveries()
            .into_iter()
            .flat_map(|d| d.bundle.events)
            .collect()
    }
}

#[async_trait]
impl EventSink for TestSink {
    async fn deliver(&self, delivery: EventDelivery) -> Result<Vec<OperationRequest>, SinkError> {
        let n = {
            let mut deliveries = self.deliveries.lock().unwrap();
            deliveries.push(delivery.clone());
            deliveries.len()
        };
        if let Some(gate) = &self.gate {
            gate.acquire().await.unwrap().forget();
        }
        Ok(match &*self.reply.lock().unwrap() {
            Some(reply) => reply(n, &delivery),
            None => Vec::new(),
        })
    }
}

async fn wait_for_deliveries(sink: &TestSink, count: usize) {
    tokio::time::timeout(Duration::from_secs(10), async {
        while sink.deliveries().len() < count {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .expect("the bundle is delivered");
}

fn endpoint_of(account: &str, sink: Arc<TestSink>, events: &[EventType]) -> RobotEndpoint {
    RobotEndpoint {
        account_id: participant(account),
        capabilities: RobotCapabilities::new(
            events.iter().map(|&e| Capability::new(e)),
            "hash",
            ProtocolVersion::V2_2,
        ),
        sink,
        registry: Registry::Passive,
    }
}

fn reacted(event: &Event) -> (String, String, Vec<String>, Vec<String>) {
    match &event.properties {
        EventProperties::BlipReactionsChanged { added, removed } => (
            event.modified_by.clone().unwrap_or_default(),
            event.blip_id.clone().unwrap_or_default(),
            added.clone(),
            removed.clone(),
        ),
        other => panic!("not a reaction event: {other:?}"),
    }
}

fn e(s: &str) -> Vec<String> {
    vec![s.to_owned()]
}

// ---- Reactions ----

#[tokio::test]
async fn reaction_deltas_merged_in_one_bundle_are_one_event_each() {
    let setup = setup(DispatcherOptions::default());
    let gate = Arc::new(Semaphore::new(0));
    let sink = TestSink::new(Some(gate.clone()));
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[EventType::BlipReactionsChanged],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT, "bob@example.com"]).await;
    let second = append(&setup.executor, &alice(), &wave, "\nsecond").await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    let set = |person: ParticipantId, blip: String, emoji: &'static str, on: bool| {
        let reactions = reactions.clone();
        let name = wave.name.clone();
        async move {
            reactions
                .set(&person, &name, &blip, emoji, on)
                .await
                .unwrap();
        }
    };
    set(alice(), wave.root_blip.clone(), "👀", true).await;
    wait_for_deliveries(&sink, 1).await;
    // While the robot is busy: set then remove the same emoji, someone
    // else's, and one on another blip.
    set(alice(), wave.root_blip.clone(), "👍", true).await;
    set(alice(), wave.root_blip.clone(), "👍", false).await;
    set(bob(), wave.root_blip.clone(), "🎉", true).await;
    set(alice(), second.clone(), "❤️", true).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    gate.add_permits(10);
    setup.dispatcher.idle().await;
    let deliveries = sink.deliveries();
    assert_eq!(2, deliveries.len());
    let events: Vec<_> = deliveries[1].bundle.events.iter().map(reacted).collect();
    let root = wave.root_blip.clone();
    assert_eq!(
        vec![
            (
                "alice@example.com".to_owned(),
                root.clone(),
                e("👍"),
                vec![]
            ),
            (
                "alice@example.com".to_owned(),
                root.clone(),
                vec![],
                e("👍")
            ),
            ("bob@example.com".to_owned(), root.clone(), e("🎉"), vec![]),
            (
                "alice@example.com".to_owned(),
                second.clone(),
                e("❤️"),
                vec![]
            ),
        ],
        events
    );
    // Both blips are in the bundle, under the conversation.
    assert_eq!(wave.name, deliveries[1].wavelet_name);
    assert!(deliveries[1].bundle.blips.contains_key(&root));
    assert!(deliveries[1].bundle.blips.contains_key(&second));
}

#[tokio::test]
async fn a_reaction_to_a_blip_deleted_before_processing_is_not_told() {
    let setup = setup(DispatcherOptions::default());
    let gate = Arc::new(Semaphore::new(0));
    let sink = TestSink::new(Some(gate.clone()));
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[EventType::BlipReactionsChanged],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT]).await;
    let doomed = append(&setup.executor, &alice(), &wave, "\ndoomed").await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "👀", true)
        .await
        .unwrap();
    wait_for_deliveries(&sink, 1).await;
    reactions
        .set(&alice(), &wave.name, &doomed, "👍", true)
        .await
        .unwrap();
    run(&setup.executor, &alice(), vec![wave.delete(&doomed)]).await;
    // Reacting to it now is refused.
    assert!(
        reactions
            .set(&alice(), &wave.name, &doomed, "🎉", true)
            .await
            .is_err()
    );
    gate.add_permits(10);
    setup.dispatcher.idle().await;
    assert_eq!(1, sink.deliveries().len(), "{:?}", sink.events());
}

#[tokio::test]
async fn a_robot_added_or_readded_hears_only_reactions_made_while_it_is_on() {
    let setup = setup(DispatcherOptions::default());
    let sink = TestSink::new(None);
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[EventType::BlipReactionsChanged],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[]).await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    let set = |emoji: &'static str, on: bool| {
        let reactions = reactions.clone();
        let name = wave.name.clone();
        let blip = wave.root_blip.clone();
        async move {
            reactions
                .set(&alice(), &name, &blip, emoji, on)
                .await
                .unwrap();
        }
    };
    // The reactions wavelet exists before the robot is on the wave.
    set("👍", true).await;
    setup.dispatcher.idle().await;
    run(&setup.executor, &alice(), vec![wave.add(ROBOT)]).await;
    setup.dispatcher.idle().await;
    assert!(sink.deliveries().is_empty());
    set("🎉", true).await;
    setup.dispatcher.idle().await;
    let events: Vec<_> = sink.events().iter().map(reacted).collect();
    assert_eq!(
        vec![(
            "alice@example.com".to_owned(),
            wave.root_blip.clone(),
            e("🎉"),
            vec![]
        )],
        events
    );
    // Removed: nothing. Re-added: again.
    run(&setup.executor, &alice(), vec![wave.remove(ROBOT)]).await;
    set("🎉", false).await;
    setup.dispatcher.idle().await;
    assert_eq!(1, sink.events().len());
    run(&setup.executor, &alice(), vec![wave.add(ROBOT)]).await;
    set("👍", false).await;
    setup.dispatcher.idle().await;
    let events: Vec<_> = sink.events().iter().map(reacted).collect();
    assert_eq!(2, events.len(), "{events:?}");
    assert_eq!(e("👍"), events[1].3);
}

#[tokio::test]
async fn upkeep_of_the_reactions_wavelet_is_no_event() {
    let setup = setup(DispatcherOptions::default());
    let sink = TestSink::new(None);
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[EventType::BlipReactionsChanged],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT]).await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "👍", true)
        .await
        .unwrap();
    setup.dispatcher.idle().await;
    assert_eq!(1, sink.deliveries().len());
    let react = reactions::react_wavelet(&wave.name).unwrap();
    let before = version(&setup.fixture, &react).await;
    // The steward brings the participants up to date.
    run(&setup.executor, &alice(), vec![wave.add("bob@example.com")]).await;
    reactions.keep(&wave.name).await;
    setup.dispatcher.idle().await;
    assert!(version(&setup.fixture, &react).await.version() > before.version());
    assert_eq!(1, sink.deliveries().len());
}

#[tokio::test]
async fn a_proxy_robot_is_told_of_reactions_but_not_of_its_own() {
    let setup = setup(DispatcherOptions::default());
    let sink = TestSink::new(None);
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[EventType::BlipReactionsChanged],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[PROXY]).await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "👍", true)
        .await
        .unwrap();
    setup.dispatcher.idle().await;
    let deliveries = sink.deliveries();
    assert_eq!(1, deliveries.len());
    assert_eq!(PROXY, deliveries[0].robot.to_participant_address());
    assert_eq!(Some("proxy"), deliveries[0].bundle.proxying_for.as_deref());
    reactions
        .set(&participant(PROXY), &wave.name, &wave.root_blip, "👀", true)
        .await
        .unwrap();
    setup.dispatcher.idle().await;
    assert_eq!(1, sink.deliveries().len());
}

#[tokio::test]
async fn reactions_of_robots_to_each_others_reactions_stop_at_the_loop_guard() {
    let setup = setup(DispatcherOptions::default());
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT, WATCHER]).await;
    let mut sinks = Vec::new();
    for (account, emoji) in [(ROBOT, "🤖"), (WATCHER, "👀")] {
        let sink = TestSink::new(None);
        let (wave_id, wavelet_id, blip) = (
            wave.wave_id.clone(),
            wave.wavelet_id.clone(),
            wave.root_blip.clone(),
        );
        // Each robot toggles its own emoji on every bundle.
        *sink.reply.lock().unwrap() = Some(Box::new(move |n, _| {
            vec![
                OperationRequest::for_wavelet(
                    OperationType::BlipSetReaction,
                    "react",
                    &wave_id,
                    &wavelet_id,
                )
                .with(ParamsProperty::BlipId, blip.as_str())
                .with(ParamsProperty::Emoji, emoji)
                .with(ParamsProperty::Remove, n % 2 == 0),
            ]
        }));
        setup.dispatcher.register(endpoint_of(
            account,
            sink.clone(),
            &[EventType::BlipReactionsChanged],
        ));
        sinks.push(sink);
    }
    Reactions::new(setup.fixture.server.clone())
        .set(&alice(), &wave.name, &wave.root_blip, "👍", true)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(20), setup.dispatcher.idle())
        .await
        .expect("the chain ends");
    let max = setup.dispatcher.options().max_hops.unwrap();
    for sink in &sinks {
        assert!(!sink.deliveries().is_empty());
        for delivery in sink.deliveries() {
            assert!(delivery.hop_count <= max, "{}", delivery.hop_count);
            for event in &delivery.bundle.events {
                assert_ne!(
                    Some(delivery.robot.to_participant_address().as_str()),
                    event.modified_by.as_deref()
                );
            }
        }
    }
    assert!(setup.dispatcher.stats().bundles_suppressed >= 1);
}

#[tokio::test]
async fn reaction_and_conversation_deltas_interleaved_in_the_queue() {
    let setup = setup(DispatcherOptions::default());
    let gate = Arc::new(Semaphore::new(0));
    let sink = TestSink::new(Some(gate.clone()));
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[
            EventType::WaveletSelfAdded,
            EventType::WaveletBlipCreated,
            EventType::BlipReactionsChanged,
        ],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT]).await;
    wait_for_deliveries(&sink, 1).await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    let one = append(&setup.executor, &alice(), &wave, "\none").await;
    reactions
        .set(&alice(), &wave.name, &one, "👍", true)
        .await
        .unwrap();
    let two = append(&setup.executor, &alice(), &wave, "\ntwo").await;
    reactions
        .set(&alice(), &wave.name, &two, "🎉", true)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    gate.add_permits(10);
    setup.dispatcher.idle().await;
    let deliveries = sink.deliveries();
    // The conversation's deltas merged, the reactions' merged; both
    // delivered under the conversation's name.
    assert_eq!(3, deliveries.len());
    assert_eq!(
        vec![EventType::WaveletBlipCreated; 2],
        types(&deliveries[1].bundle)
    );
    assert_eq!(
        vec![EventType::BlipReactionsChanged; 2],
        types(&deliveries[2].bundle)
    );
    assert!(deliveries.iter().all(|d| d.wavelet_name == wave.name));
}

#[tokio::test]
async fn a_full_queue_drops_reaction_deltas_too() {
    let setup = setup(DispatcherOptions {
        max_pending_deltas: 1,
        ..DispatcherOptions::default()
    });
    let gate = Arc::new(Semaphore::new(0));
    let sink = TestSink::new(Some(gate.clone()));
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[
            EventType::WaveletSelfAdded,
            EventType::WaveletBlipCreated,
            EventType::BlipReactionsChanged,
        ],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT]).await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    wait_for_deliveries(&sink, 1).await;
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "👍", true)
        .await
        .unwrap();
    append(&setup.executor, &alice(), &wave, "\ntwo").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    gate.add_permits(10);
    setup.dispatcher.idle().await;
    // The reaction was the oldest waiting: dropped.
    let deliveries = sink.deliveries();
    assert_eq!(2, deliveries.len());
    assert_eq!(
        vec![EventType::WaveletBlipCreated],
        types(&deliveries[1].bundle)
    );
    assert_eq!(1, setup.dispatcher.stats().deltas_dropped);
}

#[tokio::test]
async fn generate_reactions_without_a_conversation_or_capability_is_empty() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let reactions = Reactions::new(fixture.server.clone());
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "👍", true)
        .await
        .unwrap();
    let react = reactions::react_wavelet(&wave.name).unwrap();
    let zero = HashedVersionFactory::create_version_zero(&react);
    let after = snapshot(&fixture, &react).await;
    let deltas = deltas_since(&fixture, &react, &zero).await;
    let wad = WaveletAndDeltas::create(&after, deltas).unwrap();
    let generator = EventGenerator::new(RobotName::from_address(ROBOT).unwrap());
    let conversation = snapshot(&fixture, &wave.name).await;
    let all = only(&[EventType::BlipReactionsChanged]);
    // As things are: one event, from the delta that made the wavelet.
    let bundle = generator
        .generate_reactions(
            wad.snapshot_before_deltas(),
            wad.deltas(),
            &conversation,
            &all,
            EventDataConverter::V22,
        )
        .unwrap();
    assert_eq!(1, bundle.events.len());
    // No conversation in the wavelet given, no capability: nothing.
    let empty = ModelWaveletData::empty(
        &wave.name,
        alice(),
        HashedVersionFactory::create_version_zero(&wave.name),
        0,
    );
    for (conversation, capabilities) in [
        (&empty, &all),
        (&conversation, &only(&[EventType::DocumentChanged])),
    ] {
        let bundle = generator
            .generate_reactions(
                wad.snapshot_before_deltas(),
                wad.deltas(),
                conversation,
                capabilities,
                EventDataConverter::V22,
            )
            .unwrap();
        assert!(bundle.events.is_empty());
        assert!(bundle.wavelet.is_none());
    }
}

// ---- Title and tags ----

#[tokio::test]
async fn deleting_the_root_blip_changes_the_title() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    run(&executor, &alice(), vec![wave.title("First")]).await;
    append(&executor, &alice(), &wave, "\nSecond").await;
    let capabilities = only(&[EventType::WaveletTitleChanged]);
    let from = version(&fixture, &wave.name).await;
    run(&executor, &alice(), vec![wave.delete(&wave.root_blip)]).await;
    let after = snapshot(&fixture, &wave.name).await;
    let title = resonator_model::conversation::Conversation::read(&after)
        .unwrap()
        .title();
    assert_ne!("First", title);
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert_eq!(vec![EventType::WaveletTitleChanged], types(&bundle));
    assert_eq!(
        EventProperties::WaveletTitleChanged { title: Some(title) },
        bundle.events[0].properties
    );
}

#[tokio::test]
async fn implicit_explicit_and_cleared_titles() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let capabilities = only(&[EventType::WaveletTitleChanged]);
    let title_events = |bundle: &EventMessageBundle| -> Vec<Option<String>> {
        bundle
            .events
            .iter()
            .map(|event| match &event.properties {
                EventProperties::WaveletTitleChanged { title } => title.clone(),
                other => panic!("{other:?}"),
            })
            .collect()
    };
    // Implicit: the text marked as title, which changes as it is typed.
    run(
        &executor,
        &alice(),
        vec![wave.insert(&wave.root_blip, "Hello")],
    )
    .await;
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![
            wave.op(OperationType::DocumentModify, "implicit")
                .with(ParamsProperty::BlipId, wave.root_blip.as_str())
                .with(
                    ParamsProperty::ModifyAction,
                    DocumentModifyAction::annotation(ModifyHow::Annotate, "conv/title", Some("")),
                )
                .with(ParamsProperty::Range, Range::new(1, 6)),
        ],
    )
    .await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert_eq!(vec![Some("Hello".to_owned())], title_events(&bundle));
    // Explicit, then cleared, in two deltas of one bundle.
    let from = version(&fixture, &wave.name).await;
    run(&executor, &alice(), vec![wave.title("Set")]).await;
    run(&executor, &alice(), vec![wave.title("")]).await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    let titles = title_events(&bundle);
    assert_eq!(2, titles.len(), "{titles:?}");
    assert_eq!(Some("Set".to_owned()), titles[0]);
    assert_ne!(titles[0], titles[1]);
    // Set and set back in one delta: no change.
    let now = snapshot(&fixture, &wave.name).await;
    let current = resonator_model::conversation::Conversation::read(&now)
        .unwrap()
        .title();
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![wave.title("Other"), wave.title(&current)],
    )
    .await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert!(bundle.events.is_empty(), "{:?}", bundle.events);
}

#[tokio::test]
async fn tags_added_and_removed_in_one_delta_are_no_event() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let capabilities = only(&[EventType::WaveletTagsChanged]);
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![wave.tag("x", false), wave.tag("x", true)],
    )
    .await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert!(bundle.events.is_empty(), "{:?}", bundle.events);
    // A duplicate is not added; removing one that is not there is
    // nothing; a removal is an event, once per delta.
    run(
        &executor,
        &alice(),
        vec![wave.tag("a", false), wave.tag("b", false)],
    )
    .await;
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![wave.tag("a", false), wave.tag("zz", true)],
    )
    .await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert!(bundle.events.is_empty(), "{:?}", bundle.events);
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![wave.tag("a", true), wave.tag("b", true)],
    )
    .await;
    run(
        &executor,
        &bob_on(&executor, &wave).await,
        vec![wave.tag("c", false)],
    )
    .await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    // Alice's removals, Bob being added changes no tags, Bob's tag.
    let by: Vec<_> = bundle
        .events
        .iter()
        .map(|e| e.modified_by.clone().unwrap())
        .collect();
    assert_eq!(vec!["alice@example.com", "bob@example.com"], by);
    assert_eq!(vec!["c"], bundle.wavelet.as_ref().unwrap().tags);
}

async fn bob_on(executor: &OperationExecutor, wave: &Wave) -> ParticipantId {
    run(executor, &alice(), vec![wave.add("bob@example.com")]).await;
    bob()
}

// ---- Contributors ----

fn contributors_events(bundle: &EventMessageBundle) -> Vec<(String, Vec<String>, Vec<String>)> {
    bundle
        .events
        .iter()
        .filter_map(|event| match &event.properties {
            EventProperties::BlipContributorsChanged {
                contributors_added,
                contributors_removed,
            } => Some((
                event.blip_id.clone().unwrap(),
                contributors_added.clone(),
                contributors_removed.clone(),
            )),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn contributors_of_a_blip_new_in_the_same_deltas() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(
        &executor,
        &alice(),
        &[ROBOT, "bob@example.com", "carol@example.com"],
    )
    .await;
    let capabilities = only(&[EventType::BlipContributorsChanged]);
    let from = version(&fixture, &wave.name).await;
    let blip = append(&executor, &bob(), &wave, "\nby Bob").await;
    run(&executor, &carol(), vec![wave.insert(&blip, " and Carol")]).await;
    let bundle = events_with_contributors(&fixture, &wave, &from, &capabilities).await;
    // Carol became a contributor of Bob's new blip. Bob, its author, is
    // told of by the blip's creation.
    assert_eq!(
        vec![(blip.clone(), vec!["carol@example.com".to_owned()], vec![])],
        contributors_events(&bundle)
    );
    // In the reverse order of operations (content after the manifest)
    // the same.
    let from = version(&fixture, &wave.name).await;
    let reply = run(
        &executor,
        &carol(),
        vec![
            wave.op(OperationType::BlipCreateChild, "reply")
                .with(ParamsProperty::BlipId, blip.as_str())
                .with(
                    ParamsProperty::BlipData,
                    new_blip_data(&wave.wave_id, &wave.wavelet_id, "TBD_reply", "\nCarol's"),
                ),
        ],
    )
    .await;
    let reply: String = reply[0].typed(ParamsProperty::NewBlipId).unwrap();
    run(&executor, &bob(), vec![wave.insert(&reply, " Bob")]).await;
    let bundle = events_with_contributors(&fixture, &wave, &from, &capabilities).await;
    assert_eq!(
        vec![(reply, vec!["bob@example.com".to_owned()], vec![])],
        contributors_events(&bundle)
    );
}

#[tokio::test]
async fn contributors_of_a_new_wave_from_version_zero() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let zero = HashedVersionFactory::create_version_zero(&wave.name);
    run(&executor, &alice(), vec![wave.add("bob@example.com")]).await;
    run(&executor, &bob(), vec![wave.insert(&wave.root_blip, "Bob")]).await;
    let bundle = events_with_contributors(
        &fixture,
        &wave,
        &zero,
        // Without WAVELET_SELF_ADDED a robot added in the bundle hears
        // nothing more of it, as in the original.
        &only(&[
            EventType::BlipContributorsChanged,
            EventType::WaveletSelfAdded,
        ]),
    )
    .await;
    let events = contributors_events(&bundle);
    assert!(
        events
            .iter()
            .any(|(id, added, _)| *id == wave.root_blip
                && added.contains(&"bob@example.com".to_owned())),
        "{events:?}"
    );
}

#[tokio::test]
async fn contributors_with_a_long_history_of_several_writers() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(
        &executor,
        &alice(),
        &[ROBOT, "bob@example.com", "carol@example.com"],
    )
    .await;
    // A long history: Alice's blip edited by Bob many times.
    let blip = append(&executor, &alice(), &wave, "\nAlice's").await;
    for i in 0..30 {
        run(
            &executor,
            &bob(),
            vec![wave.insert(&blip, &format!(" {i}"))],
        )
        .await;
    }
    let capabilities = only(&[EventType::BlipContributorsChanged]);
    let from = version(&fixture, &wave.name).await;
    let size = doc_size(&snapshot(&fixture, &wave.name).await, &blip);
    // Carol writes; Bob writes again. A content operation that says to
    // take its author off the contributors is not kept as such by the
    // server (only undoing makes one), so Bob stays.
    submit(
        &fixture,
        &wave.name,
        &carol(),
        vec![write_x(size, &blip, UpdateContributorMethod::Add)],
    )
    .await;
    submit(
        &fixture,
        &wave.name,
        &bob(),
        vec![write_x(size + 1, &blip, UpdateContributorMethod::Remove)],
    )
    .await;
    let bundle = events_with_contributors(&fixture, &wave, &from, &capabilities).await;
    assert_eq!(
        vec![(blip.clone(), vec!["carol@example.com".to_owned()], vec![])],
        contributors_events(&bundle)
    );
}

#[tokio::test]
async fn restored_contributors_match_the_server() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(
        &executor,
        &alice(),
        &[ROBOT, "bob@example.com", "carol@example.com"],
    )
    .await;
    let blip = append(&executor, &alice(), &wave, "\nAlice's").await;
    run(&executor, &bob(), vec![wave.insert(&blip, " Bob")]).await;
    run(&executor, &bob(), vec![wave.insert(&wave.root_blip, "Bob")]).await;
    let from = version(&fixture, &wave.name).await;
    let expected = snapshot(&fixture, &wave.name).await;
    run(
        &executor,
        &carol(),
        vec![
            wave.insert(&blip, " Carol"),
            wave.insert(&wave.root_blip, "C"),
        ],
    )
    .await;
    let mut wad = wavelet_and_deltas(&fixture, &wave.name, &from).await;
    let zero = HashedVersionFactory::create_version_zero(&wave.name);
    let earlier = fixture
        .server
        .get_history(&wave.name, &zero, &from)
        .await
        .unwrap();
    wad.restore_contributors(&earlier);
    for id in [&blip, &wave.root_blip] {
        assert_eq!(
            expected.document(id).unwrap().contributors(),
            wad.snapshot_before_deltas()
                .document(id)
                .unwrap()
                .contributors(),
            "{id}"
        );
    }
}

// ---- Submitted ----

fn submitted(bundle: &EventMessageBundle) -> Vec<(String, String)> {
    bundle
        .events
        .iter()
        .filter(|e| e.event_type() == EventType::BlipSubmitted)
        .map(|e| (e.blip_id.clone().unwrap(), e.modified_by.clone().unwrap()))
        .collect()
}

#[tokio::test]
async fn blips_submitted_by_several_authors_and_after_a_deletion() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT, "bob@example.com"]).await;
    let kept = append(&executor, &alice(), &wave, "\nkept").await;
    let gone = append(&executor, &alice(), &wave, "\ngone").await;
    let capabilities = only(&[EventType::BlipSubmitted]);
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![wave.insert(&kept, "!"), wave.insert(&gone, "!")],
    )
    .await;
    run(&executor, &bob(), vec![wave.insert(&kept, "?")]).await;
    run(&executor, &alice(), vec![wave.delete(&gone)]).await;
    no_op(&fixture, &wave.name, &bob()).await;
    no_op(&fixture, &wave.name, &alice()).await;
    // A second no-op submits nothing again.
    no_op(&fixture, &wave.name, &alice()).await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert_eq!(
        vec![
            (kept.clone(), "bob@example.com".to_owned()),
            (kept.clone(), "alice@example.com".to_owned()),
        ],
        submitted(&bundle)
    );
    // The no-op in a later bundle than the edits: nothing.
    let from = version(&fixture, &wave.name).await;
    no_op(&fixture, &wave.name, &alice()).await;
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert!(bundle.events.is_empty());
}

#[tokio::test]
async fn a_submit_operation_is_an_event_on_blips_of_the_conversation_only() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let before = snapshot(&fixture, &wave.name).await;
    // The server refuses submit operations in deltas; they are made here.
    let submit_on = |author: &ParticipantId, blips: &[&str]| {
        let version = before.version() + blips.len() as u64;
        let resulting = HashedVersion::unsigned(version);
        let ops = blips
            .iter()
            .enumerate()
            .map(|(i, blip)| {
                let context = if i + 1 == blips.len() {
                    WaveletOperationContext::with_hashed_version(
                        author.clone(),
                        5,
                        1,
                        resulting.clone(),
                    )
                } else {
                    WaveletOperationContext::new(author.clone(), 5, 1)
                };
                WaveletOperation::blip(context, *blip, BlipOperation::Submit)
            })
            .collect();
        TransformedWaveletDelta::new(author.clone(), resulting, 5, ops).unwrap()
    };
    let generate = |delta: TransformedWaveletDelta| {
        EventGenerator::new(RobotName::from_address(ROBOT).unwrap())
            .generate(
                &before,
                &[delta],
                &only(&[EventType::BlipSubmitted]),
                EventDataConverter::V22,
            )
            .unwrap()
            .bundle
    };
    let bundle = generate(submit_on(&alice(), &[&wave.root_blip, "b+nowhere"]));
    assert_eq!(
        vec![(wave.root_blip.clone(), "alice@example.com".to_owned())],
        submitted(&bundle)
    );
    assert!(
        generate(submit_on(&robot(), &[&wave.root_blip]))
            .events
            .is_empty()
    );
}

// ---- Robot's own deltas ----

#[tokio::test]
async fn the_robot_hears_nothing_of_its_own_changes_of_any_new_kind() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let capabilities = only(&[
        EventType::WaveletTitleChanged,
        EventType::WaveletTagsChanged,
        EventType::BlipContributorsChanged,
        EventType::BlipSubmitted,
        EventType::DocumentChanged,
    ]);
    let from = version(&fixture, &wave.name).await;
    let blip = append(&executor, &robot(), &wave, "\nmine").await;
    run(
        &executor,
        &robot(),
        vec![
            wave.title("Robot's"),
            wave.tag("bot", false),
            wave.insert(&wave.root_blip, "r"),
        ],
    )
    .await;
    no_op(&fixture, &wave.name, &robot()).await;
    let bundle = events_with_contributors(&fixture, &wave, &from, &capabilities).await;
    assert!(bundle.events.is_empty(), "{:?}", bundle.events);
    // Someone else writing in the robot's blip is told.
    let from = version(&fixture, &wave.name).await;
    run(&executor, &alice(), vec![wave.insert(&blip, "!")]).await;
    let bundle = events_with_contributors(&fixture, &wave, &from, &capabilities).await;
    assert_eq!(
        vec![
            EventType::DocumentChanged,
            EventType::BlipContributorsChanged
        ],
        types(&bundle)
    );
}

// ---- Ordering ----

#[tokio::test]
async fn events_of_a_bundle_are_in_delta_order() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let mut capabilities = only(&[
        EventType::WaveletTitleChanged,
        EventType::WaveletTagsChanged,
        EventType::WaveletParticipantsChanged,
        EventType::BlipContributorsChanged,
        EventType::BlipSubmitted,
        EventType::DocumentChanged,
    ]);
    capabilities.remove(&EventType::DocumentChanged);
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![
            wave.tag("t", false),
            wave.add("bob@example.com"),
            wave.title("T"),
        ],
    )
    .await;
    run(&executor, &bob(), vec![wave.insert(&wave.root_blip, " b")]).await;
    no_op(&fixture, &wave.name, &bob()).await;
    let bundle = events_with_contributors(&fixture, &wave, &from, &capabilities).await;
    assert_eq!(
        vec![
            EventType::WaveletTagsChanged,
            EventType::WaveletTitleChanged,
            EventType::WaveletParticipantsChanged,
            EventType::BlipContributorsChanged,
            EventType::BlipSubmitted,
        ],
        types(&bundle)
    );
    // Generating twice gives the same.
    let again = events_with_contributors(&fixture, &wave, &from, &capabilities).await;
    assert_eq!(bundle, again);
}

// ---- Filters ----

#[tokio::test]
async fn filters_see_lines_and_unicode_and_survive_bad_patterns() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let from = version(&fixture, &wave.name).await;
    let blip = append(&executor, &alice(), &wave, "\nfirst line\nсмотри 🎉 here").await;
    let blip_created = |filter: &str| {
        let capabilities = filtered(EventType::DocumentChanged, filter);
        let wave = &wave;
        let fixture = &fixture;
        let from = from.clone();
        async move { events_for(fixture, wave, &from, ROBOT, &capabilities).await }
    };
    let matched = |bundle: &EventMessageBundle| -> bool {
        bundle
            .events
            .iter()
            .any(|e| e.blip_id.as_deref() == Some(blip.as_str()))
    };
    // Lines are separate: a word at the end of one and the start of the
    // next are not one word.
    assert!(matched(&blip_created(r"(?m)^смотри").await));
    assert!(matched(&blip_created(r"\bline\b").await));
    assert!(!matched(&blip_created(r"lineсмотри").await));
    assert!(matched(&blip_created("🎉").await));
    assert!(matched(
        &blip_created(r"\p{Cyrillic}+ \p{Emoji_Presentation}").await
    ));
    // Not a regular expression, or too big to compile: filters nothing.
    assert!(matched(&blip_created("[").await));
    assert!(matched(&blip_created("(a{1000}){1000}").await));
    // A pattern that backtracks badly elsewhere is linear here.
    let started = std::time::Instant::now();
    assert!(!matched(&blip_created("(a+)+$x").await));
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[tokio::test]
async fn filtered_out_events_leave_no_blips_in_the_bundle() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let yes = append(&executor, &alice(), &wave, "\nyes please").await;
    let no = append(&executor, &alice(), &wave, "\nno thanks").await;
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![wave.insert(&yes, "!"), wave.insert(&no, "!")],
    )
    .await;
    let mut capabilities: BTreeMap<EventType, Capability> = [(
        EventType::DocumentChanged,
        Capability::with_filter(EventType::DocumentChanged, vec![Context::SelfOnly], "yes"),
    )]
    .into_iter()
    .collect();
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert_eq!(1, bundle.events.len());
    assert!(bundle.blips.contains_key(&yes));
    assert!(!bundle.blips.contains_key(&no), "{:?}", bundle.blips.keys());
    // Everything filtered out: an empty bundle without wavelet.
    capabilities.insert(
        EventType::DocumentChanged,
        Capability::with_filter(EventType::DocumentChanged, vec![Context::SelfOnly], "never"),
    );
    let bundle = events_for(&fixture, &wave, &from, ROBOT, &capabilities).await;
    assert!(bundle.events.is_empty());
    assert!(bundle.wavelet.is_none());
    assert!(bundle.blips.is_empty());
    assert!(bundle.threads.is_empty());
}

#[tokio::test]
async fn a_reaction_filter_matches_the_blip_reacted_to() {
    let setup = setup(DispatcherOptions::default());
    let sink = TestSink::new(None);
    setup.dispatcher.register(RobotEndpoint {
        capabilities: RobotCapabilities::new(
            [Capability::with_filter(
                EventType::BlipReactionsChanged,
                Capability::DEFAULT_CONTEXTS.to_vec(),
                "vote",
            )],
            "hash",
            ProtocolVersion::V2_2,
        ),
        ..endpoint_of(ROBOT, sink.clone(), &[])
    });
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT]).await;
    let vote = append(&setup.executor, &alice(), &wave, "\nvote here").await;
    let reactions = Reactions::new(setup.fixture.server.clone());
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "👍", true)
        .await
        .unwrap();
    reactions
        .set(&alice(), &wave.name, &vote, "👍", true)
        .await
        .unwrap();
    setup.dispatcher.idle().await;
    let events: Vec<_> = sink.events().iter().map(reacted).collect();
    assert_eq!(1, events.len(), "{events:?}");
    assert_eq!(vote, events[0].1);
}

// ---- Found in review ----

#[tokio::test]
async fn a_blip_is_submitted_when_the_no_op_comes_in_a_later_bundle() {
    let setup = setup(DispatcherOptions::default());
    let sink = TestSink::new(None);
    setup.dispatcher.register(endpoint_of(
        ROBOT,
        sink.clone(),
        &[EventType::BlipSubmitted],
    ));
    let wave = new_wave(&setup.executor, &alice(), &[ROBOT, "bob@example.com"]).await;
    let blip = append(&setup.executor, &alice(), &wave, "\nhello").await;
    setup.dispatcher.idle().await;
    // Bob edits, the robot gets each delta on its own, then he finishes.
    run(&setup.executor, &bob(), vec![wave.insert(&blip, " Bob")]).await;
    setup.dispatcher.idle().await;
    run(
        &setup.executor,
        &bob(),
        vec![wave.insert(&wave.root_blip, "B")],
    )
    .await;
    setup.dispatcher.idle().await;
    no_op(&setup.fixture, &wave.name, &bob()).await;
    setup.dispatcher.idle().await;
    let mut told: Vec<_> = sink
        .events()
        .iter()
        .filter(|e| e.event_type() == EventType::BlipSubmitted)
        .map(|e| (e.blip_id.clone().unwrap(), e.modified_by.clone().unwrap()))
        .collect();
    told.sort();
    let mut expected = vec![
        (blip.clone(), "bob@example.com".to_owned()),
        (wave.root_blip.clone(), "bob@example.com".to_owned()),
    ];
    expected.sort();
    assert_eq!(expected, told);
    // Alice appended earlier and finishes now; then Bob again: nothing
    // more for Bob, he changed nothing since.
    no_op(&setup.fixture, &wave.name, &alice()).await;
    no_op(&setup.fixture, &wave.name, &bob()).await;
    setup.dispatcher.idle().await;
    let after: Vec<_> = sink
        .events()
        .iter()
        .skip(2)
        .map(|e| e.modified_by.clone().unwrap())
        .collect();
    assert_eq!(vec!["alice@example.com".to_owned()], after);
}

#[tokio::test]
async fn an_unworthy_change_is_not_an_edit_to_submit() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT, "bob@example.com"]).await;
    run(
        &executor,
        &alice(),
        vec![wave.insert(&wave.root_blip, "Hello")],
    )
    .await;
    let from = version(&fixture, &wave.name).await;
    // Bob only marks a word as misspelt (an annotation not attributed).
    run(
        &executor,
        &bob(),
        vec![
            wave.op(OperationType::DocumentModify, "spell")
                .with(ParamsProperty::BlipId, wave.root_blip.as_str())
                .with(
                    ParamsProperty::ModifyAction,
                    DocumentModifyAction::annotation(ModifyHow::Annotate, "spell", Some("x")),
                )
                .with(ParamsProperty::Range, Range::new(1, 3)),
        ],
    )
    .await;
    no_op(&fixture, &wave.name, &bob()).await;
    let bundle = events_for(
        &fixture,
        &wave,
        &from,
        ROBOT,
        &only(&[EventType::BlipSubmitted, EventType::BlipContributorsChanged]),
    )
    .await;
    assert!(bundle.events.is_empty(), "{:?}", bundle.events);
}

#[tokio::test]
async fn a_reaction_made_while_the_robot_was_off_is_not_told_after_it_is_back() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let reactions = Reactions::new(fixture.server.clone());
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "👍", true)
        .await
        .unwrap();
    let react = reactions::react_wavelet(&wave.name).unwrap();
    let from = version(&fixture, &react).await;
    run(&executor, &alice(), vec![wave.remove(ROBOT)]).await;
    reactions
        .set(&alice(), &wave.name, &wave.root_blip, "🎉", true)
        .await
        .unwrap();
    run(&executor, &alice(), vec![wave.add(ROBOT)]).await;
    // Processed late, with the robot on the conversation again.
    let wad = wavelet_and_deltas(&fixture, &react, &from).await;
    let bundle = EventGenerator::new(RobotName::from_address(ROBOT).unwrap())
        .generate_reactions(
            wad.snapshot_before_deltas(),
            wad.deltas(),
            &snapshot(&fixture, &wave.name).await,
            &only(&[EventType::BlipReactionsChanged]),
            EventDataConverter::V22,
        )
        .unwrap();
    assert!(bundle.events.is_empty(), "{:?}", bundle.events);
}

#[tokio::test]
async fn a_filter_too_long_filters_nothing() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[ROBOT]).await;
    let from = version(&fixture, &wave.name).await;
    run(
        &executor,
        &alice(),
        vec![wave.insert(&wave.root_blip, "text")],
    )
    .await;
    let long = format!("never{}", "x?".repeat(1000));
    let bundle = events_for(
        &fixture,
        &wave,
        &from,
        ROBOT,
        &filtered(EventType::DocumentChanged, &long),
    )
    .await;
    assert_eq!(vec![EventType::DocumentChanged], types(&bundle));
    let bundle = events_for(
        &fixture,
        &wave,
        &from,
        ROBOT,
        &filtered(EventType::DocumentChanged, "never"),
    )
    .await;
    assert!(bundle.events.is_empty());
}
