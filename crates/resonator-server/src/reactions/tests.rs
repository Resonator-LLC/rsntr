use super::*;

fn name(wavelet: &str) -> WaveletName {
    WaveletName::of(
        WaveId::of("example.com", "w+1").unwrap(),
        WaveletId::of("example.com", wavelet).unwrap(),
    )
}

fn person(address: &str) -> ParticipantId {
    ParticipantId::of(address).unwrap()
}

#[test]
fn emoji_are_the_fully_qualified_ones() {
    for emoji in [
        "\u{1F44D}",
        "\u{1F44D}\u{1F3FD}",
        "\u{2764}\u{FE0F}",
        "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}",
        "\u{1F1E6}\u{1F1F2}",
        "#\u{FE0F}\u{20E3}",
    ] {
        assert!(is_emoji(emoji), "{emoji}");
    }
    for not in [
        "",
        "a",
        ":)",
        "\u{1F44D}\u{1F44D}",
        "\u{1F44D} ",
        "\u{2764}",
        "\u{1F3FD}",
        "\u{200D}",
    ] {
        assert!(!is_emoji(not), "{not:?}");
    }
}

#[test]
fn a_reactions_wavelet_is_named_after_its_conversation() {
    let react = react_wavelet(&name("conv+root")).unwrap();
    assert_eq!(react.wavelet_id.id(), "react+root");
    assert!(is_react_wavelet(&react.wavelet_id));
    assert_eq!(conversation_of(&react), Some(name("conv+root")));
    assert_eq!(
        react_wavelet(&name("conv+Ab_9")).unwrap().wavelet_id.id(),
        "react+Ab_9"
    );
    for other in ["user+alice@example.com", "app+g", "react+root"] {
        assert_eq!(react_wavelet(&name(other)), None, "{other}");
    }
    assert!(!is_react_wavelet(&name("conv+root").wavelet_id));
}

/// A reactions wavelet after `steps`: who sets (or removes) which emoji
/// on which blip. Every delta passes the host's check.
fn after(steps: &[(&str, &str, &str, bool)]) -> WaveletData {
    let react = name("react+root");
    let people: Vec<ParticipantId> = ["alice@example.com", "bob@example.com"]
        .into_iter()
        .map(person)
        .collect();
    let blips: BTreeSet<String> = ["b+1", "b+2"].into_iter().map(str::to_owned).collect();
    let mut current: Option<WaveletData> = None;
    for &(who, blip, emoji, on) in steps {
        let author = person(who);
        let mut wavelet = changed(
            &react,
            current.clone(),
            &people,
            &blips,
            &Change {
                author: &author,
                blip,
                emoji,
                on,
            },
            1,
        )
        .unwrap();
        if let Some(delta) = wavelet.take_delta() {
            check_delta(&react, &delta).unwrap();
        }
        current = Some(wavelet.into_data());
    }
    current.unwrap()
}

fn shown(data: &WaveletData) -> Vec<String> {
    read(data, None)
        .into_iter()
        .map(|(blip, list)| {
            let list: Vec<String> = list
                .iter()
                .map(|r| {
                    let names: Vec<&str> =
                        r.by.iter().map(|a| a.split('@').next().unwrap()).collect();
                    format!("{}:{}", r.emoji, names.join(","))
                })
                .collect();
            format!("{blip} {}", list.join(" "))
        })
        .collect()
}

#[test]
fn reactions_are_set_once_and_removed() {
    let (a, b) = ("alice@example.com", "bob@example.com");
    let data = after(&[
        (a, "b+1", "\u{1F44D}", true),
        (b, "b+1", "\u{1F44D}", true),
        (a, "b+1", "\u{1F44D}", true),
        (a, "b+1", "\u{1F389}", true),
        (b, "b+2", "\u{2764}\u{FE0F}", true),
        (b, "b+1", "\u{1F389}", false),
    ]);
    assert_eq!(
        shown(&data),
        [
            "b+1 \u{1F44D}:alice,bob \u{1F389}:alice",
            "b+2 \u{2764}\u{FE0F}:bob"
        ]
    );
    assert_eq!(data.participants().len(), 2);
    let data = after(&[
        (a, "b+1", "\u{1F44D}", true),
        (b, "b+1", "\u{1F44D}", true),
        (a, "b+1", "\u{1F44D}", false),
        (b, "b+1", "\u{1F44D}", false),
    ]);
    assert!(shown(&data).is_empty());
}

#[test]
fn only_the_blips_asked_for_are_read() {
    let data = after(&[
        ("alice@example.com", "b+1", "\u{1F44D}", true),
        ("alice@example.com", "b+2", "\u{1F44D}", true),
    ]);
    let only: BTreeSet<String> = BTreeSet::from(["b+2".to_owned()]);
    assert_eq!(read(&data, Some(&only)).keys().collect::<Vec<_>>(), ["b+2"]);
}

#[test]
fn the_host_takes_a_change_to_a_persons_document_from_that_person_only() {
    let react = name("react+root");
    let (alice, bob) = (person("alice@example.com"), person("bob@example.com"));
    let data = after(&[("alice@example.com", "b+1", "\u{1F44D}", true)]);
    // Bob takes Alice's reaction away, and writes one in her name.
    for emoji_on in [false, true] {
        let mut wavelet = OpBasedWavelet::new(data.clone(), bob.clone(), 2);
        wavelet
            .edit_document(&person_doc(&alice), |doc| {
                if emoji_on {
                    let end = doc.view().size();
                    doc.create_element(end, "r", &[("b", "b+2"), ("e", "\u{1F4A9}")])?;
                } else {
                    let first = doc.view().child_elements(doc.view().root()).next().unwrap();
                    doc.delete_node(first)?;
                }
                Ok(())
            })
            .unwrap();
        let delta = wavelet.take_delta().unwrap();
        let refusal = check_delta(&react, &delta).unwrap_err();
        assert!(refusal.contains("their own reactions"), "{refusal}");
        // The same delta in a conversation is nobody's business here.
        assert!(check_delta(&name("conv+root"), &delta).is_ok());
    }
    // Participants are for any participant to change.
    let mut wavelet = OpBasedWavelet::new(data, bob.clone(), 2);
    wavelet
        .add_participant(&person("carol@example.com"))
        .unwrap();
    assert!(check_delta(&react, &wavelet.take_delta().unwrap()).is_ok());
}
