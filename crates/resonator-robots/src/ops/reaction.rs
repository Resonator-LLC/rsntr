//! `blip.setReaction`: emoji reactions to blips. Not in the original,
//! which had no reactions.

use std::collections::BTreeMap;

use resonator_model::id::ParticipantId;
use resonator_server::reactions::{ReactionError, react_wavelet};

use super::context::OperationContext;
use crate::api::{InvalidRequest, OperationRequest, ParamsProperty};

/// `blip.setReaction`: sets the participant's reaction `emoji` to the blip
/// `blipId` of a conversation, or with `remove` takes it away. Setting
/// one that is set, or removing one that is not, changes nothing and is
/// fine.
///
/// Reactions are kept beside the conversation, in a wavelet clients do
/// not write (see `resonator_server::reactions`), so unlike other
/// operations this one acts on the server at once: the blip has to be
/// there already, which one created earlier in the same batch is not.
pub(super) async fn set(
    operation: &OperationRequest,
    context: &mut OperationContext<'_>,
    participant: &ParticipantId,
) -> Result<(), InvalidRequest> {
    let name = context.operation_wavelet_name(operation)?;
    let blip = operation.required_string(ParamsProperty::BlipId)?;
    let emoji = operation.required_string(ParamsProperty::Emoji)?;
    let remove = operation.boolean(ParamsProperty::Remove).unwrap_or(false);
    let submitted = match context
        .executor
        .reactions
        .set(participant, &name, &blip, emoji.trim(), !remove)
        .await
    {
        Ok(submitted) => submitted,
        Err(ReactionError::NoBlip | ReactionError::NoConversation)
            if context.blip_made_in_batch(&name, &blip) =>
        {
            return Err(InvalidRequest::new(format!(
                "Blip {blip} was made in the same batch and is not on the server yet: \
                 react to it in a later batch"
            )));
        }
        Err(error) => return Err(InvalidRequest::new(error.to_string())),
    };
    if let (Some(submitted), Some(react)) = (submitted, react_wavelet(&name)) {
        context.note_submitted(&react, participant, submitted);
    }
    context.construct_response(operation, BTreeMap::new());
    Ok(())
}
