use super::*;
pub(super) fn temporal_reply(
    writer: &mut impl Write,
    id: u32,
    frame: Option<mutracer_native::api::OfflineFrame>,
    format: Format,
    done: bool,
    latency: u32,
    elapsed_ms: Option<f64>,
    supplement: Option<Value>,
    plan: Option<Value>,
) -> Result<()> {
    let mut header = json!({"type":"frames","id":id,"done":done,"latency":latency,"frames":[]});
    if let Some(plan) = plan {
        header["plan"] = plan;
    }
    if let Some(elapsed_ms) = elapsed_ms {
        header["elapsedMs"] = json!(elapsed_ms);
    }
    if let Some(supplement) = &supplement {
        header["supplement"] = supplement.clone();
    }
    if let Some(frame) = frame {
        let bytes = crate::temporal::encode(&frame, format)?;
        if bytes.len() > MAX_PAYLOAD {
            return Err(Error::budget(
                "Temporal frame exceeds the stdio payload limit",
            ));
        }
        header["frames"] =
            json!([{"frame":frame.index,"actualExposure":frame.actual_exposure,"offset":0,"bytes":bytes.len(),"format":format}]);
        header["bytes"] = json!(bytes.len());
        reply(writer, header, Some(&bytes))
    } else {
        reply(writer, header, None)
    }
}
