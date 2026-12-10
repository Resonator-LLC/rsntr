//! Adversarial tests of the operations that are not in the original's
//! services: `blip.setReaction`, `robot.fetchWave` with `returnReactions`,
//! `wavelet.modifyTag`, `wavelet.removeSelf`, `wavelet.setDatadoc`,
//! `wavelet.appendDatadoc` and `wavelet.modifyParticipantRole`.

mod common;

use common::*;
use resonator_model::id::{ParticipantId, WaveletName};
use resonator_robots::api::*;
use resonator_robots::ops::*;
use resonator_server::waveserver::WaveletProvider;
use serde_json::{Value, json};

fn op(operation: OperationType, id: &str, wave: &Wave) -> OperationRequest {
    OperationRequest::for_wavelet(operation, id, &wave.wave_id, &wave.wavelet_id)
}

fn blip_op(operation: OperationType, id: &str, wave: &Wave, blip_id: &str) -> OperationRequest {
    OperationRequest::for_blip(operation, id, &wave.wave_id, &wave.wavelet_id, blip_id)
}

fn new_blip(wave: &Wave, temp_id: &str, content: &str) -> BlipData {
    new_blip_data(&wave.wave_id, &wave.wavelet_id, temp_id, content)
}

struct Wave {
    wave_id: String,
    wavelet_id: String,
    root_blip: String,
    name: WaveletName,
}

impl Wave {
    /// The same wave with another wavelet id.
    fn with_wavelet(&self, wavelet_id: &str) -> Wave {
        Wave {
            wave_id: self.wave_id.clone(),
            wavelet_id: wavelet_id.to_owned(),
            root_blip: self.root_blip.clone(),
            name: self.name.clone(),
        }
    }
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

fn error_of(response: &JsonRpcResponse) -> &str {
    response
        .error_message()
        .unwrap_or_else(|| panic!("expected an error, got {response:?}"))
}

fn assert_ok(responses: &[JsonRpcResponse]) {
    for response in responses {
        assert!(!response.is_error(), "{response:?}");
    }
}

fn react(wave: &Wave, blip: &str, emoji: &str) -> OperationRequest {
    blip_op(OperationType::BlipSetReaction, "react", wave, blip).with(ParamsProperty::Emoji, emoji)
}

fn fetch_reactions(wave: &Wave) -> OperationRequest {
    op(OperationType::RobotFetchWave, "fetch", wave).with(ParamsProperty::ReturnReactions, true)
}

fn tag(wave: &Wave, name: &str) -> OperationRequest {
    op(OperationType::WaveletModifyTag, "tag", wave).with(ParamsProperty::Name, name)
}

fn set_datadoc(wave: &Wave, name: &str, value: &str) -> OperationRequest {
    op(OperationType::WaveletSetDatadoc, "set", wave)
        .with(ParamsProperty::DatadocName, name)
        .with(ParamsProperty::DatadocValue, value)
}

fn append_datadoc(wave: &Wave, name: &str, value: &str) -> OperationRequest {
    op(OperationType::WaveletAppendDatadoc, "append", wave)
        .with(ParamsProperty::DatadocName, name)
        .with(ParamsProperty::DatadocValue, value)
}

fn role(wave: &Wave, address: &str, role: &str) -> OperationRequest {
    op(OperationType::WaveletModifyParticipantRole, "role", wave)
        .with(ParamsProperty::ParticipantId, address)
        .with(ParamsProperty::ParticipantRole, role)
}

fn remove_self(wave: &Wave) -> OperationRequest {
    op(OperationType::WaveletRemoveSelf, "leave", wave)
}

async fn fetch_as(
    executor: &OperationExecutor,
    actor: &ParticipantId,
    wave: &Wave,
) -> (WaveletData, JsonRpcResponse) {
    let responses = executor
        .execute(actor, Registry::DataApi, vec![fetch_reactions(wave)])
        .await;
    assert_ok(&responses);
    (
        responses[0].typed(ParamsProperty::WaveletData).unwrap(),
        responses[0].clone(),
    )
}

fn reactions_of(response: &JsonRpcResponse) -> Value {
    response.data().unwrap()[&ParamsProperty::Reactions].clone()
}

fn robot() -> ParticipantId {
    participant("robot@example.com")
}

fn proxy() -> ParticipantId {
    participant("robot+carol@example.com")
}

/// A wave of Alice with the robot and its proxy `robot+carol` on it.
async fn wave_with_proxy(executor: &OperationExecutor) -> Wave {
    new_wave(
        executor,
        &alice(),
        &["robot@example.com", "robot+carol@example.com"],
    )
    .await
}

/// The XML of every document of a wavelet, by id.
async fn documents(
    fixture: &Fixture,
    name: &WaveletName,
) -> std::collections::BTreeMap<String, String> {
    let snapshot = fixture
        .server
        .get_snapshot(name)
        .await
        .unwrap()
        .unwrap()
        .snapshot;
    snapshot
        .documents()
        .map(|doc| (doc.id().to_owned(), doc.content().to_xml_string()))
        .collect()
}

// ---- proxyingFor ----

#[tokio::test]
async fn a_reaction_by_proxy_is_the_proxys() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = wave_with_proxy(&executor).await;
    let result = executor
        .execute_detailed(
            &robot(),
            Registry::Active,
            &[react(&wave, &wave.root_blip, "👍").with(ParamsProperty::ProxyingFor, "carol")],
            None,
        )
        .await;
    assert_ok(&result.responses);
    assert_eq!(1, result.submissions.len());
    assert_eq!(proxy(), result.submissions[0].author);
    assert!(result.all_submitted());
    let (_, response) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        json!({wave.root_blip.clone(): [{"emoji": "👍", "by": ["robot+carol@example.com"]}]}),
        reactions_of(&response)
    );
    // A proxy that is not on the conversation cannot react.
    let responses = executor
        .execute(
            &robot(),
            Registry::Active,
            vec![react(&wave, &wave.root_blip, "🎉").with(ParamsProperty::ProxyingFor, "dave")],
        )
        .await;
    assert_eq!("You are not on this conversation.", error_of(&responses[0]));
    // The proxy fetches the reactions it may see.
    let responses = executor
        .execute(
            &robot(),
            Registry::Active,
            vec![fetch_reactions(&wave).with(ParamsProperty::ProxyingFor, "carol")],
        )
        .await;
    assert_ok(&responses);
    assert_eq!(
        json!({wave.root_blip.clone(): [{"emoji": "👍", "by": ["robot+carol@example.com"]}]}),
        reactions_of(&responses[0])
    );
}

#[tokio::test]
async fn wavelet_operations_by_proxy_are_the_proxys() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = wave_with_proxy(&executor).await;
    let proxied = |request: OperationRequest| request.with(ParamsProperty::ProxyingFor, "carol");
    let result = executor
        .execute_detailed(
            &robot(),
            Registry::Active,
            &[
                proxied(tag(&wave, "by-proxy")),
                proxied(set_datadoc(&wave, "state", "proxy")),
                proxied(role(&wave, "bob@example.com", "FULL")),
                proxied(role(&wave, "alice@example.com", "READ_ONLY")),
            ],
            None,
        )
        .await;
    assert!(error_of(&result.responses[2]).contains("bob@example.com is not a member"));
    assert_ok(&[
        result.responses[0].clone(),
        result.responses[1].clone(),
        result.responses[3].clone(),
    ]);
    assert!(result.all_submitted(), "{:?}", result.submissions);
    assert_eq!(1, result.submissions.len());
    assert_eq!(proxy(), result.submissions[0].author);
    assert_eq!(vec![0, 1, 2, 3], result.submissions[0].operation_indices);
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(vec!["by-proxy"], data.tags);
    assert_eq!(
        Some("proxy"),
        data.data_documents.get("state").map(String::as_str)
    );
    assert_eq!(
        Some("READ_ONLY"),
        data.participant_roles
            .get("alice@example.com")
            .map(String::as_str)
    );
    // removeSelf by proxy removes the proxy, not the robot.
    let result = executor
        .execute_detailed(
            &robot(),
            Registry::Active,
            &[proxied(remove_self(&wave))],
            None,
        )
        .await;
    assert_ok(&result.responses);
    assert!(result.all_submitted());
    assert_eq!(
        vec!["alice@example.com", "robot@example.com"],
        fixture.participants(&wave.name).await
    );
    // Gone, the proxy cannot leave again.
    let responses = executor
        .execute(
            &robot(),
            Registry::Active,
            vec![proxied(remove_self(&wave))],
        )
        .await;
    assert!(responses[0].is_error());
    assert_eq!(
        vec!["alice@example.com", "robot@example.com"],
        fixture.participants(&wave.name).await
    );
}

// ---- Temporary ids ----

#[tokio::test]
async fn new_wavelet_operations_take_temporary_wave_ids() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let temp = Wave {
        wave_id: "example.com/TBD_wave".to_owned(),
        wavelet_id: "example.com/conv+root".to_owned(),
        root_blip: "TBD_blip".to_owned(),
        name: WaveletName::of(
            resonator_robots::convert::deserialise_wave_id("example.com/w+x").unwrap(),
            resonator_robots::convert::deserialise_wavelet_id("example.com/conv+root").unwrap(),
        ),
    };
    let result = executor
        .execute_detailed(
            &alice(),
            Registry::DataApi,
            &[
                create_wavelet_request("create", &["bob@example.com"]),
                tag(&temp, "t"),
                set_datadoc(&temp, "d", "v"),
                role(&temp, "bob@example.com", "READ_ONLY"),
                react(&temp, "TBD_blip", "👍"),
                react(&temp, "b+sB", "👍"),
                remove_self(&temp).with(ParamsProperty::ProxyingFor, "nobody"),
            ],
            None,
        )
        .await;
    assert_ok(&result.responses[..4]);
    // The wave is not on the server yet: a reaction to it cannot be set.
    let first = error_of(&result.responses[4]);
    let second = error_of(&result.responses[5]);
    assert!(first.contains("same batch"), "{first}");
    assert!(second.contains("same batch"), "{second}");
    assert!(result.responses[6].is_error());
    // The rest of the batch is made, and no reaction.
    assert!(result.all_submitted(), "{:?}", result.submissions);
    assert_eq!(1, result.submissions.len());
    let name = result.submissions[0].wavelet_name.clone();
    let wave = Wave {
        wave_id: data_string(&result.responses[0], ParamsProperty::WaveId),
        wavelet_id: data_string(&result.responses[0], ParamsProperty::WaveletId),
        root_blip: data_string(&result.responses[0], ParamsProperty::BlipId),
        name,
    };
    let (data, response) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(vec!["t"], data.tags);
    assert_eq!(Some("v"), data.data_documents.get("d").map(String::as_str));
    assert_eq!(
        Some("READ_ONLY"),
        data.participant_roles
            .get("bob@example.com")
            .map(String::as_str)
    );
    assert_eq!(json!({}), reactions_of(&response));
}

#[tokio::test]
async fn a_reaction_to_a_blip_of_the_same_batch_is_a_clear_error() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let result = executor
        .execute_detailed(
            &alice(),
            Registry::DataApi,
            &[
                op(OperationType::WaveletAppendBlip, "append", &wave)
                    .with(ParamsProperty::BlipData, new_blip(&wave, "TBD_new", "\nhi")),
                react(&wave, "TBD_new", "👍"),
                react(&wave, "TBD_never", "👍"),
                react(&wave, &wave.root_blip, "👍"),
            ],
            None,
        )
        .await;
    let new_id = data_string(&result.responses[0], ParamsProperty::NewBlipId);
    let error = error_of(&result.responses[1]);
    assert!(error.contains("same batch"), "{error}");
    assert!(result.responses[2].is_error());
    assert_ok(&result.responses[3..]);
    // Its real id does not work either: the blip is not there yet.
    let result2 = executor
        .execute_detailed(
            &alice(),
            Registry::DataApi,
            &[
                op(OperationType::WaveletAppendBlip, "append", &wave)
                    .with(ParamsProperty::BlipData, new_blip(&wave, "TBD_x", "\nyo")),
                react(&wave, "b+sD", "👍"),
            ],
            None,
        )
        .await;
    assert_eq!(
        "b+sD",
        data_string(&result2.responses[0], ParamsProperty::NewBlipId)
    );
    assert!(result2.responses[1].is_error());
    assert!(result2.all_submitted());
    // Nothing half done: the blips are there, the one reaction too.
    assert!(result.all_submitted());
    let (_, response) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        json!({wave.root_blip.clone(): [{"emoji": "👍", "by": ["alice@example.com"]}]}),
        reactions_of(&response)
    );
    let conversation = fixture.doc_xml(&wave.name, "conversation").await;
    assert!(conversation.contains(&new_id), "{conversation}");
    assert!(conversation.contains("b+sD"), "{conversation}");
    // Once there, a later batch can react to it.
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![react(&wave, &new_id, "🎉")],
            )
            .await,
    );
}

// ---- Bound batches, rejection, apply ----

#[tokio::test]
async fn a_bound_batch_reacts_and_tags() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &["robot@example.com"]).await;
    let seen = fixture
        .server
        .get_snapshot(&wave.name)
        .await
        .unwrap()
        .unwrap()
        .snapshot;
    let result = executor
        .execute_detailed(
            &robot(),
            Registry::Passive,
            &[
                react(&wave, &wave.root_blip, "👀"),
                tag(&wave, "seen"),
                set_datadoc(&wave, "robot", "state"),
                role(&wave, "alice@example.com", "FULL"),
            ],
            Some(BoundWavelet { snapshot: seen }),
        )
        .await;
    assert_ok(&result.responses);
    assert!(result.all_submitted(), "{:?}", result.submissions);
    assert_eq!(2, result.submissions.len());
    assert!(
        result.submissions[0]
            .wavelet_name
            .wavelet_id
            .id()
            .starts_with("react+")
    );
    assert_eq!(vec![0], result.submissions[0].operation_indices);
    assert_eq!(wave.name, result.submissions[1].wavelet_name);
    assert_eq!(vec![1, 2, 3], result.submissions[1].operation_indices);
}

#[tokio::test]
async fn a_rejected_delta_does_not_fail_the_reaction_of_the_batch() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = wave_with_proxy(&executor).await;
    let seen = fixture
        .server
        .get_snapshot(&wave.name)
        .await
        .unwrap()
        .unwrap()
        .snapshot;
    // The proxy is removed after the robot saw the wavelet.
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![
                    op(
                        OperationType::WaveletRemoveParticipantNewsyntax,
                        "remove",
                        &wave,
                    )
                    .with(ParamsProperty::ParticipantId, "robot+carol@example.com"),
                ],
            )
            .await,
    );
    let result = executor
        .execute_detailed(
            &robot(),
            Registry::Passive,
            &[
                react(&wave, &wave.root_blip, "👍"),
                tag(&wave, "late").with(ParamsProperty::ProxyingFor, "carol"),
                set_datadoc(&wave, "own", "fine"),
            ],
            Some(BoundWavelet { snapshot: seen }),
        )
        .await;
    assert_ok(&result.responses);
    assert!(!result.all_submitted());
    let reported = result.responses_with_submit_errors();
    assert!(!reported[0].is_error(), "{:?}", reported[0]);
    assert!(
        error_of(&reported[1]).starts_with("Failed to apply the changes to "),
        "{reported:?}"
    );
    assert!(!reported[2].is_error(), "{:?}", reported[2]);
    let (data, response) = fetch_as(&executor, &alice(), &wave).await;
    assert!(data.tags.is_empty());
    assert_eq!(
        Some("fine"),
        data.data_documents.get("own").map(String::as_str)
    );
    assert_eq!(
        json!({wave.root_blip.clone(): [{"emoji": "👍", "by": ["robot@example.com"]}]}),
        reactions_of(&response)
    );
}

#[tokio::test]
async fn apply_submits_reactions_and_reports_them() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let applied = executor
        .apply(
            &alice(),
            Registry::DataApi,
            &[react(&wave, &wave.root_blip, "👍"), tag(&wave, "x")],
            None,
        )
        .await;
    assert_ok(&applied.responses);
    // The reaction was submitted at once; the tag is a pending delta.
    assert_eq!(1, applied.submitted.len());
    assert!(applied.submitted[0].result.is_ok());
    assert_eq!(1, applied.deltas.len());
    assert_eq!(vec![1], applied.deltas[0].operation_indices);
    let (data, response) = fetch_as(&executor, &alice(), &wave).await;
    assert!(data.tags.is_empty());
    assert_eq!(
        json!({wave.root_blip.clone(): [{"emoji": "👍", "by": ["alice@example.com"]}]}),
        reactions_of(&response)
    );
}

// ---- Wavelets that are not conversations ----

#[tokio::test]
async fn new_operations_refuse_wavelets_that_are_not_conversations() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    // Make the reactions wavelet exist.
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![react(&wave, &wave.root_blip, "👍")],
            )
            .await,
    );
    let before = documents(&fixture, &react_name(&wave)).await;
    for wavelet in [
        "example.com/react+root",
        "example.com/user+alice@example.com",
        "example.com/nothing+here",
        "not an id",
    ] {
        let other = wave.with_wavelet(wavelet);
        let requests = vec![
            react(&other, &wave.root_blip, "🎉"),
            react(&other, "by+alice@example.com", "🎉"),
            tag(&other, "x"),
            remove_self(&other),
            set_datadoc(&other, "x", "y"),
            append_datadoc(&other, "x", "y"),
            role(&other, "alice@example.com", "READ_ONLY"),
            fetch_reactions(&other),
        ];
        let result = executor
            .execute_detailed(&alice(), Registry::DataApi, &requests, None)
            .await;
        for (index, response) in result.responses.iter().enumerate() {
            assert!(
                response.is_error(),
                "{wavelet}, operation {index}: {response:?}"
            );
        }
        assert!(
            result.all_submitted(),
            "{wavelet}: {:?}",
            result.submissions
        );
    }
    // Alice is still on the conversation, and the reactions are untouched.
    assert_eq!(
        vec!["alice@example.com"],
        fixture.participants(&wave.name).await
    );
    assert_eq!(before, documents(&fixture, &react_name(&wave)).await);
}

fn react_name(wave: &Wave) -> WaveletName {
    resonator_server::reactions::react_wavelet(&wave.name).unwrap()
}

// ---- Access ----

#[tokio::test]
async fn non_participants_can_do_none_of_it() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let requests = vec![
        react(&wave, &wave.root_blip, "👍"),
        tag(&wave, "x"),
        remove_self(&wave),
        set_datadoc(&wave, "x", "y"),
        append_datadoc(&wave, "x", "y"),
        role(&wave, "alice@example.com", "READ_ONLY"),
        role(&wave, "bob@example.com", "FULL"),
        fetch_reactions(&wave),
    ];
    for registry in [
        Registry::Active,
        Registry::DataApi,
        Registry::Passive,
        Registry::Agent,
    ] {
        let result = executor
            .execute_detailed(&bob(), registry, &requests, None)
            .await;
        for response in &result.responses {
            assert!(response.is_error(), "{registry:?}: {response:?}");
        }
        assert!(result.submissions.is_empty(), "{:?}", result.submissions);
    }
}

// ---- Emoji ----

#[tokio::test]
async fn emoji_edge_cases() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let good = [" 👍 ", "👍🏽", "👩‍💻", "🇦🇲", "❤️", "🏳️‍🌈", "👨‍👩‍👧‍👦"];
    for emoji in good {
        let responses = executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![react(&wave, &wave.root_blip, emoji)],
            )
            .await;
        assert_ok(&responses);
    }
    let long = "👍".repeat(10_000);
    let bad = [
        "",
        "   ",
        "thumbs up",
        "👍👍",
        "a",
        "1",
        "<r/>",
        "\"",
        "👍\u{0}",
        "\u{200d}",
        long.as_str(),
    ];
    for emoji in bad {
        let responses = executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![react(&wave, &wave.root_blip, emoji)],
            )
            .await;
        assert_eq!(
            "That is not an emoji a reaction can be.",
            error_of(&responses[0]),
            "{emoji:?}"
        );
    }
    let (_, response) = fetch_as(&executor, &alice(), &wave).await;
    let emoji: Vec<String> = reactions_of(&response)[&wave.root_blip]
        .as_array()
        .unwrap()
        .iter()
        .map(|reaction| reaction["emoji"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(vec!["👍", "👍🏽", "👩‍💻", "🇦🇲", "❤️", "🏳️‍🌈", "👨‍👩‍👧‍👦"], emoji);
    // Removing with surrounding whitespace removes the trimmed one.
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![react(&wave, &wave.root_blip, "\t👍\n").with(ParamsProperty::Remove, true)],
            )
            .await,
    );
    let (_, response) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        6,
        reactions_of(&response)[&wave.root_blip]
            .as_array()
            .unwrap()
            .len()
    );
}

// ---- Fetching reactions ----

#[tokio::test]
async fn fetched_reactions_leave_out_deleted_blips_and_removed_people() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &["bob@example.com"]).await;
    // A wave that never had a reaction: no reactions wavelet.
    let (_, response) = fetch_as(&executor, &bob(), &wave).await;
    assert_eq!(json!({}), reactions_of(&response));
    let responses = executor
        .execute(
            &alice(),
            Registry::DataApi,
            vec![
                op(OperationType::WaveletAppendBlip, "append", &wave)
                    .with(ParamsProperty::BlipData, new_blip(&wave, "TBD_1", "\nbye")),
            ],
        )
        .await;
    let doomed = data_string(&responses[0], ParamsProperty::NewBlipId);
    for actor in [alice(), bob()] {
        assert_ok(
            &executor
                .execute(
                    &actor,
                    Registry::DataApi,
                    vec![
                        react(&wave, &doomed, "👍"),
                        react(&wave, &wave.root_blip, "🎉"),
                    ],
                )
                .await,
        );
    }
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![blip_op(OperationType::BlipDelete, "delete", &wave, &doomed)],
            )
            .await,
    );
    let (_, response) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        json!({wave.root_blip.clone(): [
            {"emoji": "🎉", "by": ["alice@example.com", "bob@example.com"]}
        ]}),
        reactions_of(&response)
    );
    // A reaction to the deleted blip is refused.
    let responses = executor
        .execute(
            &alice(),
            Registry::DataApi,
            vec![react(&wave, &doomed, "👀")],
        )
        .await;
    assert_eq!("The message is no longer there.", error_of(&responses[0]));
    // Bob leaves; he can no longer fetch, and Alice still sees his
    // reaction.
    assert_ok(
        &executor
            .execute(&bob(), Registry::DataApi, vec![remove_self(&wave)])
            .await,
    );
    let responses = executor
        .execute(&bob(), Registry::DataApi, vec![fetch_reactions(&wave)])
        .await;
    assert!(responses[0].is_error());
    let (_, response) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        json!({wave.root_blip.clone(): [
            {"emoji": "🎉", "by": ["alice@example.com", "bob@example.com"]}
        ]}),
        reactions_of(&response)
    );
    // returnReactions false or a string other than "true": no key.
    for value in [json!(false), json!("no"), json!("TRUE")] {
        let responses = executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![
                    op(OperationType::RobotFetchWave, "fetch", &wave)
                        .with(ParamsProperty::ReturnReactions, value.clone()),
                ],
            )
            .await;
        assert_ok(&responses);
        let has = responses[0]
            .data()
            .unwrap()
            .contains_key(&ParamsProperty::Reactions);
        assert_eq!(value == json!("TRUE"), has, "{value}");
    }
}

// ---- Data documents ----

#[tokio::test]
async fn data_documents_cannot_reach_other_documents() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &["bob@example.com"]).await;
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![
                    tag(&wave, "keep"),
                    role(&wave, "bob@example.com", "READ_ONLY"),
                ],
            )
            .await,
    );
    let before = documents(&fixture, &wave.name).await;
    let long = "n".repeat(5_000);
    let names = [
        wave.root_blip.as_str(),
        "b+x",
        "conversation",
        "tags",
        "roles",
        "r",
        "r+x",
        "+",
        "~",
        "~+",
        "a+b",
        "a~b",
        "m/read",
        "with space",
        "ünï 🎉",
        long.as_str(),
    ];
    let requests: Vec<OperationRequest> = names
        .iter()
        .map(|name| set_datadoc(&wave, name, "overwritten"))
        .collect();
    let result = executor
        .execute_detailed(&alice(), Registry::DataApi, &requests, None)
        .await;
    assert_ok(&result.responses);
    assert!(result.all_submitted(), "{:?}", result.submissions);
    let after = documents(&fixture, &wave.name).await;
    for (id, xml) in &before {
        assert_eq!(Some(xml), after.get(id), "{id} changed");
    }
    // Each name is read back as given.
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    for name in names {
        assert_eq!(
            Some("overwritten"),
            data.data_documents.get(name).map(String::as_str),
            "{name}"
        );
    }
    assert_eq!(vec!["keep"], data.tags);
    assert_eq!(
        Some("READ_ONLY"),
        data.participant_roles
            .get("bob@example.com")
            .map(String::as_str)
    );
}

#[tokio::test]
async fn data_document_values() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    // Appending to one that is not there makes it.
    let result = executor
        .execute_detailed(
            &alice(),
            Registry::DataApi,
            &[
                append_datadoc(&wave, "new", "a"),
                append_datadoc(&wave, "new", ""),
                append_datadoc(&wave, "new", "b"),
                set_datadoc(&wave, "xml", "<b>&amp;</b> \"'"),
                set_datadoc(&wave, "unicode", "Ünï 👍🏽 \u{10FFFD}"),
                set_datadoc(&wave, "lines", "one\ntwo\tthree"),
            ],
            None,
        )
        .await;
    assert_ok(&result.responses);
    assert!(result.all_submitted(), "{:?}", result.submissions);
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        Some("ab"),
        data.data_documents.get("new").map(String::as_str)
    );
    // The documents' XML: escaped.
    assert_eq!(
        Some("&lt;b&gt;&amp;amp;&lt;/b&gt; \"'"),
        data.data_documents.get("xml").map(String::as_str),
    );
    assert!(data.data_documents.contains_key("unicode"));
    assert!(data.data_documents.contains_key("lines"));
}

#[tokio::test]
async fn a_bad_data_document_value_does_not_empty_the_document() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![set_datadoc(&wave, "state", "kept")],
            )
            .await,
    );
    for value in ["\u{0}", "a\u{1}b", "\u{FFFE}", "\u{FDD0}", "\u{202E}"] {
        let result = executor
            .execute_detailed(
                &alice(),
                Registry::DataApi,
                &[set_datadoc(&wave, "state", value)],
                None,
            )
            .await;
        assert!(
            result.all_submitted(),
            "{value:?}: {:?}",
            result.submissions
        );
        let (data, _) = fetch_as(&executor, &alice(), &wave).await;
        let now = data
            .data_documents
            .get("state")
            .cloned()
            .unwrap_or_default();
        if result.responses[0].is_error() {
            // Refused: the document is as it was.
            assert_eq!("kept", now, "{value:?}");
        } else {
            assert_ne!("", now, "{value:?}");
            // Put it back.
            assert_ok(
                &executor
                    .execute(
                        &alice(),
                        Registry::DataApi,
                        vec![set_datadoc(&wave, "state", "kept")],
                    )
                    .await,
            );
        }
    }
}

#[tokio::test]
async fn data_document_parameters_of_the_wrong_kind() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let json_batch = json!([
        {"id": "1", "method": "wavelet.setDatadoc", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id,
            "datadocName": 7, "datadocValue": true}},
        {"id": "2", "method": "wavelet.setDatadoc", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id,
            "datadocValue": "x"}},
        {"id": "3", "method": "wavelet.appendDatadoc", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id,
            "datadocName": "n"}},
        {"id": "4", "method": "wavelet.setDatadoc", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id}},
    ]);
    let requests = deserialize_operations(&json_batch.to_string()).unwrap();
    let responses = executor
        .execute(&alice(), Registry::DataApi, requests)
        .await;
    assert_ok(&responses[..1]);
    assert_eq!("property DATADOC_NAME not found", error_of(&responses[1]));
    assert_eq!("Nothing to append", error_of(&responses[2]));
    assert_eq!("property DATADOC_NAME not found", error_of(&responses[3]));
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        Some("true"),
        data.data_documents.get("7").map(String::as_str)
    );
    // A kind Gson cannot read as a string refuses the batch, cleanly.
    for params in [
        json!({"datadocName": {"a": 1}}),
        json!({"datadocValue": [1]}),
    ] {
        let batch = json!([{"id": "1", "method": "wavelet.setDatadoc", "params": params}]);
        assert!(deserialize_operations(&batch.to_string()).is_err());
    }
}

// ---- Tags ----

#[tokio::test]
async fn tag_edge_cases() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let long = "t".repeat(5_000);
    let names = ["<b>", "&amp;", "a b", "ünï 🎉", "\"'", long.as_str()];
    let mut requests: Vec<OperationRequest> = names.iter().map(|name| tag(&wave, name)).collect();
    requests.push(tag(&wave, "<b>"));
    let result = executor
        .execute_detailed(&alice(), Registry::DataApi, &requests, None)
        .await;
    assert_ok(&result.responses);
    assert!(result.all_submitted(), "{:?}", result.submissions);
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(
        names.iter().map(|n| (*n).to_owned()).collect::<Vec<_>>(),
        data.tags
    );
    // An empty name, a noncharacter, a missing name.
    let responses = executor
        .execute(
            &alice(),
            Registry::DataApi,
            vec![
                tag(&wave, ""),
                tag(&wave, "a\u{FFFE}b"),
                op(OperationType::WaveletModifyTag, "tag", &wave),
                tag(&wave, "<b>").with(ParamsProperty::ModifyHow, "REMOVE"),
            ],
        )
        .await;
    for response in &responses[..3] {
        assert!(response.is_error(), "{response:?}");
    }
    assert_ok(&responses[3..]);
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert_eq!(5, data.tags.len(), "{:?}", data.tags);
    assert!(!data.tags.contains(&"<b>".to_owned()));
}

#[tokio::test]
async fn an_unknown_modify_how_is_an_error() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let responses = executor
        .execute(
            &alice(),
            Registry::DataApi,
            vec![
                tag(&wave, "x").with(ParamsProperty::ModifyHow, "add"),
                tag(&wave, "y").with(ParamsProperty::ModifyHow, "delete"),
                tag(&wave, "x").with(ParamsProperty::ModifyHow, "remove"),
            ],
        )
        .await;
    assert_ok(&responses[..1]);
    assert!(responses[1].is_error(), "{:?}", responses[1]);
    assert_ok(&responses[2..]);
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert!(data.tags.is_empty(), "{:?}", data.tags);
}

#[tokio::test]
async fn equal_tags_from_two_authors_are_all_removed() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = wave_with_proxy(&executor).await;
    // Robot and proxy each add the tag on their own copy: two deltas.
    let result = executor
        .execute_detailed(
            &robot(),
            Registry::Active,
            &[
                tag(&wave, "same"),
                tag(&wave, "same").with(ParamsProperty::ProxyingFor, "carol"),
            ],
            None,
        )
        .await;
    assert_ok(&result.responses);
    assert!(result.all_submitted());
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    let count = data.tags.iter().filter(|t| *t == "same").count();
    assert!(count >= 1);
    assert_ok(
        &executor
            .execute(
                &robot(),
                Registry::Active,
                vec![tag(&wave, "same").with(ParamsProperty::ModifyHow, "remove")],
            )
            .await,
    );
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert!(data.tags.is_empty(), "{:?}", data.tags);
}

// ---- Roles ----

#[tokio::test]
async fn role_edge_cases_keep_the_roles_document_valid() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &["bob@example.com"]).await;
    let result = executor
        .execute_detailed(
            &alice(),
            Registry::DataApi,
            &[
                // Herself, the last FULL participant: recorded, not enforced.
                role(&wave, "alice@example.com", "READ_ONLY"),
                role(&wave, "bob@example.com", "READ_ONLY"),
                // Twice in one batch: the last counts, once.
                role(&wave, "bob@example.com", "FULL"),
                role(&wave, "BOB@EXAMPLE.COM", "READ_ONLY"),
                role(&wave, "not an address", "FULL"),
                role(&wave, "", "FULL"),
                role(&wave, "bob@example.com", "full"),
                role(&wave, "bob@example.com", ""),
                op(OperationType::WaveletModifyParticipantRole, "role", &wave)
                    .with(ParamsProperty::ParticipantId, "bob@example.com"),
                op(OperationType::WaveletModifyParticipantRole, "role", &wave)
                    .with(ParamsProperty::ParticipantRole, "FULL"),
                role(&wave, "@example.com", "FULL"),
            ],
            None,
        )
        .await;
    assert_ok(&result.responses[..3]);
    for (index, response) in result.responses.iter().enumerate().skip(4) {
        assert!(response.is_error(), "{index}: {response:?}");
    }
    assert!(result.all_submitted(), "{:?}", result.submissions);
    let roles = fixture.doc_xml(&wave.name, "roles").await;
    assert_eq!(1, roles.matches("bob@example.com").count(), "{roles}");
    assert_eq!(1, roles.matches("alice@example.com").count(), "{roles}");
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    let expected_bob = if result.responses[3].is_error() {
        "FULL"
    } else {
        "READ_ONLY"
    };
    assert_eq!(
        Some(expected_bob),
        data.participant_roles
            .get("bob@example.com")
            .map(String::as_str)
    );
    assert_eq!(
        Some("READ_ONLY"),
        data.participant_roles
            .get("alice@example.com")
            .map(String::as_str)
    );
    // READ_ONLY is not enforced: Alice still writes.
    let responses = executor
        .execute(&alice(), Registry::DataApi, vec![tag(&wave, "still")])
        .await;
    assert_ok(&responses);
}

#[tokio::test]
async fn a_removed_participant_keeps_no_role_of_its_own() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &["bob@example.com"]).await;
    assert_ok(
        &executor
            .execute(
                &alice(),
                Registry::DataApi,
                vec![role(&wave, "bob@example.com", "READ_ONLY")],
            )
            .await,
    );
    assert_ok(
        &executor
            .execute(&bob(), Registry::DataApi, vec![remove_self(&wave)])
            .await,
    );
    let (data, _) = fetch_as(&executor, &alice(), &wave).await;
    assert!(!data.participant_roles.contains_key("bob@example.com"));
}

// ---- removeSelf ----

#[tokio::test]
async fn the_last_participant_leaves() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let result = executor
        .execute_detailed(
            &alice(),
            Registry::DataApi,
            &[remove_self(&wave), tag(&wave, "after"), remove_self(&wave)],
            None,
        )
        .await;
    // The batch's copy no longer has Alice: the second leave fails.
    assert!(!result.responses[0].is_error(), "{:?}", result.responses[0]);
    assert!(result.responses[2].is_error());
    assert!(result.all_submitted(), "{:?}", result.submissions);
    assert!(fixture.participants(&wave.name).await.is_empty());
    // Nobody can reach the wave any more.
    let responses = executor
        .execute(&alice(), Registry::DataApi, vec![fetch_reactions(&wave)])
        .await;
    assert!(responses[0].is_error());
}

// ---- Registries and the wire ----

#[test]
fn every_registry_has_the_new_operations() {
    let new = [
        OperationType::BlipSetReaction,
        OperationType::WaveletModifyTag,
        OperationType::WaveletRemoveSelf,
        OperationType::WaveletSetDatadoc,
        OperationType::WaveletAppendDatadoc,
        OperationType::WaveletModifyParticipantRole,
    ];
    for registry in [
        Registry::Active,
        Registry::DataApi,
        Registry::Passive,
        Registry::Agent,
    ] {
        for operation in new {
            assert!(registry.supports(operation), "{registry:?} {operation:?}");
        }
    }
    assert!(!Registry::Passive.supports(OperationType::RobotFetchWave));
}

#[test]
fn new_params_round_trip_through_json() {
    let request = OperationRequest::for_blip(
        OperationType::BlipSetReaction,
        "r",
        "example.com/w+a",
        "example.com/conv+root",
        "b+a",
    )
    .with(ParamsProperty::Emoji, "👍🏽")
    .with(ParamsProperty::Remove, true)
    .with(ParamsProperty::ReturnReactions, true);
    let value = request.to_value();
    assert_eq!("blip.setReaction", value["method"]);
    assert_eq!("👍🏽", value["params"]["emoji"]);
    assert_eq!(true, value["params"]["remove"]);
    assert_eq!(true, value["params"]["returnReactions"]);
    assert_eq!(request, OperationRequest::from_value(&value).unwrap());
    // Wrong kinds: Gson's leniency for strings and booleans...
    let parsed = OperationRequest::from_value(&json!({
        "id": "x", "method": "blip.setReaction",
        "params": {"emoji": 5, "remove": "TRUE"}
    }))
    .unwrap();
    assert_eq!(Some("5".to_owned()), parsed.string(ParamsProperty::Emoji));
    assert_eq!(Some(true), parsed.boolean(ParamsProperty::Remove));
    // ...and what Gson cannot read refuses the request, as an error.
    for params in [
        json!({"returnReactions": 1}),
        json!({"reactions": [1]}),
        json!({"emoji": ["👍"]}),
        json!({"remove": {"a": 1}}),
    ] {
        assert!(
            OperationRequest::from_value(
                &json!({"id": "x", "method": "blip.setReaction", "params": params})
            )
            .is_err(),
            "{params}"
        );
    }
    // The response key.
    let response = JsonRpcResponse::from_value(&json!({
        "id": "f", "data": {"reactions": {"b+a": [{"emoji": "👍", "by": ["a@example.com"]}]}}
    }))
    .unwrap();
    assert_eq!(
        json!({"b+a": [{"emoji": "👍", "by": ["a@example.com"]}]}),
        response.get(ParamsProperty::Reactions).cloned().unwrap()
    );
    assert_eq!(
        Some(ParamsProperty::Reactions),
        ParamsProperty::from_key("reactions")
    );
    assert_eq!(
        OperationType::BlipSetReaction,
        OperationType::from_method_name("blip.setReaction")
    );
}

#[tokio::test]
async fn missing_and_wrong_reaction_params_are_clean_errors() {
    let fixture = Fixture::new();
    let executor = fixture.executor();
    let wave = new_wave(&executor, &alice(), &[]).await;
    let json_batch = json!([
        {"id": "1", "method": "blip.setReaction", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id, "emoji": "👍"}},
        {"id": "2", "method": "blip.setReaction", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id,
            "blipId": wave.root_blip}},
        {"id": "3", "method": "blip.setReaction", "params": {
            "waveletId": wave.wavelet_id, "blipId": wave.root_blip, "emoji": "👍"}},
        {"id": "4", "method": "blip.setReaction", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id,
            "blipId": wave.root_blip, "emoji": 1}},
        {"id": "5", "method": "blip.setReaction", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id,
            "blipId": wave.root_blip, "emoji": "👍", "remove": "yes"}},
        {"id": "6", "method": "blip.setReaction", "params": {
            "waveId": "", "waveletId": "", "blipId": "", "emoji": "👍"}},
        {"id": "7", "method": "blip.setReaction", "params": {
            "waveId": wave.wave_id, "waveletId": wave.wavelet_id,
            "blipId": "", "emoji": "👍"}},
    ]);
    // Without params at all the batch is refused, cleanly.
    let bare = json!([{"id": "8", "method": "blip.setReaction"}]);
    assert!(deserialize_operations(&bare.to_string()).is_err());
    let requests = deserialize_operations(&json_batch.to_string()).unwrap();
    let result = executor
        .execute_detailed(&alice(), Registry::DataApi, &requests, None)
        .await;
    for (index, response) in result.responses.iter().enumerate() {
        // 5: "yes" is not "true", so not a removal: the reaction is set.
        assert_eq!(index != 4, response.is_error(), "{response:?}");
    }
    assert_eq!(1, result.submissions.len());
    assert_eq!(vec![4], result.submissions[0].operation_indices);
    assert_eq!("property BLIP_ID not found", error_of(&result.responses[0]));
    assert_eq!("property EMOJI not found", error_of(&result.responses[1]));
    assert_eq!("property WAVE_ID not found", error_of(&result.responses[2]));
}
