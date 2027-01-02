use super::*;

pub(super) const MAX_HEADER: usize = 1024 * 1024;
pub(super) const MAX_PAYLOAD: usize = 512 * 1024 * 1024;
pub(super) const MAX_DESCRIPTOR: usize = 3 * MAX_PAYLOAD;

pub(super) struct Packet {
    pub(super) header: Value,
    pub(super) bytes: Vec<u8>,
}

pub(super) fn read_packet(reader: &mut impl BufRead) -> Result<Option<Packet>> {
    let mut line = Vec::new();
    let count = (&mut *reader)
        .take(MAX_HEADER as u64 + 1)
        .read_until(b'\n', &mut line)
        .map_err(|e| invalid("", e.to_string()))?;
    if count == 0 {
        return Ok(None);
    }
    if count > MAX_HEADER || line.last() != Some(&b'\n') {
        return Err(invalid(
            "",
            "Header is too large or missing its LF terminator",
        ));
    }
    let header: Value =
        serde_json::from_slice(&line).map_err(|e| invalid("", format!("Invalid header: {e}")))?;
    if !header.is_object() {
        return Err(invalid("", "Expected a header object"));
    }
    let mut bytes = Vec::new();
    if let Some(length) = header.get("bytes") {
        let limit = if header["type"] == "scene"
            && matches!(
                header["format"].as_str(),
                Some("descriptor-v9" | "descriptor-delta")
            ) {
            MAX_DESCRIPTOR
        } else {
            MAX_PAYLOAD
        };
        let length = length
            .as_u64()
            .filter(|n| *n <= limit as u64)
            .ok_or_else(|| {
                invalid(
                    "/bytes",
                    "Payload exceeds the advertised limit or length is not an integer",
                )
            })? as usize;
        let mut prefix = [0; 4];
        reader
            .read_exact(&mut prefix)
            .map_err(|e| invalid("/bytes", format!("Missing payload prefix: {e}")))?;
        if u32::from_le_bytes(prefix) as usize != length {
            return Err(invalid("/bytes", "Header length and binary prefix differ"));
        }
        bytes
            .try_reserve_exact(length)
            .map_err(|e| Error::budget(e.to_string()))?;
        reader
            .take(length as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| invalid("/bytes", e.to_string()))?;
        if bytes.len() != length {
            return Err(invalid("/bytes", "Truncated payload"));
        }
    }
    Ok(Some(Packet { header, bytes }))
}

pub(super) fn reply(writer: &mut impl Write, header: Value, bytes: Option<&[u8]>) -> Result<()> {
    let send = (|| {
        writeln!(writer, "{header}")?;
        if let Some(bytes) = bytes {
            writer.write_all(&(bytes.len() as u32).to_le_bytes())?;
            writer.write_all(bytes)?;
        }
        writer.flush()
    })();
    send.map_err(|e: io::Error| invalid("", format!("Cannot write protocol reply: {e}")))
}

pub(super) fn reply_warning(
    writer: &mut impl Write,
    id: u32,
    frame: u32,
    target_samples: u32,
    warning: &Warning,
) -> Result<()> {
    reply(
        writer,
        json!({"type":"progress","id":id,"frame":frame,"samples":0,
            "targetSamples":target_samples,"warning":warning}),
        None,
    )
}

#[test]
fn only_descriptor_packets_can_exceed_the_asset_budget() {
    for (format, length, allowed) in [
        ("descriptor-v9", MAX_DESCRIPTOR, true),
        ("descriptor-delta", MAX_PAYLOAD + 1, true),
        ("shot-json", MAX_PAYLOAD + 1, false),
        ("descriptor-v9", MAX_DESCRIPTOR + 1, false),
    ] {
        // A missing prefix fails before allocation, after the size check.
        let line = format!(
            "{}\n",
            json!({"type":"scene", "format":format, "bytes":length})
        );
        let error = read_packet(&mut line.as_bytes()).err().unwrap().to_string();
        assert_eq!(error.contains("Missing payload prefix"), allowed, "{error}");
    }
}
