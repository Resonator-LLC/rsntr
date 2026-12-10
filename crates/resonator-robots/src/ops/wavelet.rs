//! Operations on a wavelet as a whole (`ParticipantServices`,
//! `CreateWaveletService`, `WaveletSetTitleService`).

use resonator_model::conversation::{WaveletBasedConversation, make_wavelet_conversational};
use resonator_model::doc::XmlFragment;
use resonator_model::docop::utf16::is_valid_text;
use resonator_model::id::constants::{ROBOT_PREFIX, ROLES_DATA_DOC_ID};
use resonator_model::id::util::join;
use resonator_model::id::{IdGenerator, ParticipantId, WaveletName};
use resonator_model::schema::account::ROLES;

use super::context::{OperationContext, RobotWavelet};
use crate::api::{
    Event, EventProperties, InvalidRequest, OperationRequest, OperationType, ParamsProperty,
    WaveletData,
};
use crate::convert::{
    deserialise_wave_id, deserialise_wavelet_id, root_blip_id, serialise_wave_id,
    serialise_wavelet_id,
};

fn invalid(error: impl std::fmt::Display) -> InvalidRequest {
    InvalidRequest::new(error.to_string())
}

/// `wavelet.addParticipant` and `wavelet.removeParticipant`.
pub(super) async fn participant(
    operation: &OperationRequest,
    operation_type: OperationType,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let name = context
        .open_operation_wavelet(operation, participant)
        .await?;
    let now = context.now();
    let event = {
        let mut conversation = context.conversation(&name, participant)?;
        let target_address = operation.required_string(ParamsProperty::ParticipantId)?;
        let target = ParticipantId::of(&target_address).map_err(|_| {
            InvalidRequest::new(format!(
                "Target ParticipantId {target_address} is not valid"
            ))
        })?;
        let root_blip_id = root_blip_id(&conversation.read()?);
        let is_member = conversation.wavelet.participants().contains(&target);
        let mut added = Vec::new();
        let mut removed = Vec::new();
        match operation_type {
            OperationType::WaveletAddParticipantNewsyntax => {
                if is_member {
                    return Err(InvalidRequest::new(format!(
                        "{} is already a member of wavelet",
                        target.address()
                    )));
                }
                conversation
                    .conversation()?
                    .add_participant(&target)
                    .map_err(invalid)?;
                added.push(target.address().to_owned());
            }
            OperationType::WaveletRemoveParticipantNewsyntax => {
                if !is_member {
                    return Err(InvalidRequest::new(format!(
                        "{} is not a member of wavelet",
                        target.address()
                    )));
                }
                conversation
                    .conversation()?
                    .remove_participant(&target)
                    .map_err(invalid)?;
                removed.push(target.address().to_owned());
            }
            other => {
                return Err(InvalidRequest::new(format!(
                    "This OperationService does not implement operation of type {}",
                    other.method()
                )));
            }
        }
        Event::new(
            participant.address(),
            now,
            Some(&root_blip_id),
            EventProperties::WaveletParticipantsChanged {
                participants_added: added,
                participants_removed: removed,
            },
        )
    };
    context.process_event(operation, &event);
    Ok(())
}

/// `robot.createWavelet` (and `wavelet.create` for passive robots): a new
/// wave with a conversation, an empty root blip, and the creator and the
/// given participants.
pub(super) async fn create(
    operation: &OperationRequest,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let wavelet_data: WaveletData = operation.required(ParamsProperty::WaveletData)?;
    let mut participants = vec![participant.clone()];
    for address in &wavelet_data.participants {
        participants.push(ParticipantId::of(address).map_err(|_| {
            InvalidRequest::new(format!("{address} is not a valid participant address"))
        })?);
    }
    // The ids the client uses for the new wavelet, usually temporary ones.
    let client_ids = match (
        wavelet_data
            .wave_id
            .as_deref()
            .and_then(deserialise_wave_id),
        wavelet_data
            .wavelet_id
            .as_deref()
            .and_then(deserialise_wavelet_id),
    ) {
        (Some(wave_id), Some(wavelet_id)) => (wave_id, wavelet_id),
        _ => return Err(InvalidRequest::new("Invalid id")),
    };
    let now = context.now();
    let (new_wavelet, name, root_blip) = {
        let mut ids = context.executor.ids();
        // ConversationUtil.generateWaveletName
        let name = WaveletName::of(
            ids.new_wave_id().map_err(invalid)?,
            ids.new_conversation_root_wavelet_id().map_err(invalid)?,
        );
        let mut new_wavelet = RobotWavelet::empty(participant, &name, now);
        let wavelet = new_wavelet.op_based_wavelet(participant);
        make_wavelet_conversational(wavelet).map_err(invalid)?;
        let root_blip = WaveletBasedConversation::new(wavelet, &mut *ids)
            .map_err(invalid)?
            .append_blip("")
            .map_err(invalid)?;
        for new_participant in &participants {
            wavelet.add_participant(new_participant).map_err(invalid)?;
        }
        (new_wavelet, name, root_blip)
    };
    context.put_wavelet(&client_ids.0, &client_ids.1, new_wavelet)?;
    context.touch(&name, participant);
    // The new wavelet is in the context now; remember the root blip under
    // the client's id for it.
    context
        .conversation(&name, participant)?
        .put_blip(wavelet_data.root_blip_id.as_deref(), &root_blip);
    let event = Event::new(
        participant.address(),
        now,
        Some(&root_blip),
        EventProperties::WaveletCreated {
            message: operation.string(ParamsProperty::Message),
            wave_id: Some(serialise_wave_id(&name.wave_id)),
            wavelet_id: Some(serialise_wavelet_id(&name.wavelet_id)),
        },
    );
    context.process_event(operation, &event);
    Ok(())
}

/// `wavelet.setTitle`: an explicit title on the root blip.
pub(super) async fn set_title(
    operation: &OperationRequest,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let title = operation.required_string(ParamsProperty::WaveletTitle)?;
    let name = context
        .open_operation_wavelet(operation, participant)
        .await?;
    let mut conversation = context.conversation(&name, participant)?;
    if conversation.read()?.root_thread().first_blip().is_none() {
        return Err(InvalidRequest::new(
            "The wavelet has no root blip to carry a title",
        ));
    }
    conversation
        .conversation()?
        .set_explicit_title(&title)
        .map_err(invalid)
}

/// `wavelet.modifyTag`: adds the tag `name` to the conversation, or with
/// `modifyHow` "remove" takes it away ("add" or none adds; another value
/// is an error). A tag that is already there is not added again, removing
/// takes away every copy of it, and removing one that is not there is
/// fine.
///
/// The original names the operation and has no service for it; this is
/// what the robot API's `Tags.add` and `Tags.remove` meant.
pub(super) async fn modify_tag(
    operation: &OperationRequest,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let tag = operation.required_string(ParamsProperty::Name)?;
    if tag.is_empty() {
        return Err(InvalidRequest::new("A tag needs a name"));
    }
    // Absent or "add" adds; an unknown way is an error rather than an
    // add the robot did not ask for.
    let remove = match operation.string(ParamsProperty::ModifyHow) {
        None => false,
        Some(how) if how.eq_ignore_ascii_case("add") => false,
        Some(how) if how.eq_ignore_ascii_case("remove") => true,
        Some(how) => {
            return Err(InvalidRequest::new(format!(
                "modifyHow {how} is not add or remove"
            )));
        }
    };
    let name = context
        .open_operation_wavelet(operation, participant)
        .await?;
    let mut conversation = context.conversation(&name, participant)?;
    let has = conversation.read()?.tags().contains(&tag);
    if remove {
        // Two authors adding the same tag at once leave it twice; all go.
        while conversation
            .conversation()?
            .remove_tag(&tag)
            .map_err(invalid)?
        {}
    } else if !has {
        conversation
            .conversation()?
            .add_tag(&tag)
            .map_err(invalid)?;
    }
    Ok(())
}

/// `wavelet.removeSelf`: the participant leaves the wavelet. (Named by
/// the original, which has no service for it.)
pub(super) async fn remove_self(
    operation: &OperationRequest,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let name = context
        .open_operation_wavelet(operation, participant)
        .await?;
    let mut conversation = context.conversation(&name, participant)?;
    if !conversation.wavelet.participants().contains(participant) {
        return Err(InvalidRequest::new(format!(
            "{} is not a member of wavelet",
            participant.address()
        )));
    }
    conversation
        .conversation()?
        .remove_participant(participant)
        .map_err(invalid)
}

/// `wavelet.setDatadoc` and `wavelet.appendDatadoc`: a robot's data
/// document `datadocName` of the wavelet, the document `r+<name>`, which
/// `waveletData.dataDocuments` shows under its name. Setting replaces its
/// content with the text `datadocValue`, or empties it without one;
/// appending adds the text at its end. (Named by the original, which has
/// no service for them.)
pub(super) async fn datadoc(
    operation: &OperationRequest,
    operation_type: OperationType,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let datadoc = operation.required_string(ParamsProperty::DatadocName)?;
    if datadoc.is_empty() {
        return Err(InvalidRequest::new("A data document needs a name"));
    }
    let value = operation.string(ParamsProperty::DatadocValue);
    let append = operation_type == OperationType::WaveletAppendDatadoc;
    if append && value.is_none() {
        return Err(InvalidRequest::new("Nothing to append"));
    }
    // Checked first: setting empties the document before it adds the
    // text, and a refused text must not leave it emptied.
    if value.as_deref().is_some_and(|value| !is_valid_text(value)) {
        return Err(InvalidRequest::new(
            "The value has characters a document cannot hold",
        ));
    }
    let name = context
        .open_operation_wavelet(operation, participant)
        .await?;
    let conversation = context.conversation(&name, participant)?;
    let doc_id = join(&[ROBOT_PREFIX, &datadoc]);
    conversation
        .wavelet
        .edit_document(&doc_id, |doc| {
            if !append {
                let root = doc.view().root();
                doc.empty_element(root)?;
            }
            if let Some(value) = value.as_deref().filter(|value| !value.is_empty()) {
                doc.append_xml(&XmlFragment::text(value))?;
            }
            Ok(())
        })
        .map_err(invalid)
}

/// `wavelet.modifyParticipantRole`: assigns the role `participantRole`
/// (`FULL` or `READ_ONLY`) to a participant, in the wavelet's roles
/// document; `waveletData.participantRoles` shows it. (Named by the
/// original, which has no service for it.)
///
/// The role is recorded and reported; this server does not enforce it.
pub(super) async fn participant_role(
    operation: &OperationRequest,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let address = operation.required_string(ParamsProperty::ParticipantId)?;
    let role = operation.required_string(ParamsProperty::ParticipantRole)?;
    if !ROLES.contains(&role.as_str()) {
        return Err(InvalidRequest::new(format!(
            "{role} is not a role: one of {}",
            ROLES.join(", ")
        )));
    }
    let target = ParticipantId::of(&address)
        .map_err(|_| InvalidRequest::new(format!("Target ParticipantId {address} is not valid")))?;
    let name = context
        .open_operation_wavelet(operation, participant)
        .await?;
    let conversation = context.conversation(&name, participant)?;
    if !conversation.wavelet.participants().contains(&target) {
        return Err(InvalidRequest::new(format!(
            "{} is not a member of wavelet",
            target.address()
        )));
    }
    conversation
        .wavelet
        .edit_document(ROLES_DATA_DOC_ID, |doc| {
            // The last assignment of an address counts; earlier ones go.
            loop {
                let view = doc.view();
                let old = view.child_elements(view.root()).find(|&element| {
                    view.has_tag(element, "assign")
                        && view.attribute(element, "address") == Some(target.address())
                });
                match old {
                    Some(element) => doc.delete_node(element)?,
                    None => break,
                }
            }
            let end = doc.view().size();
            doc.create_element(
                end,
                "assign",
                &[("address", target.address()), ("role", &role)],
            )?;
            Ok(())
        })
        .map_err(invalid)
}
