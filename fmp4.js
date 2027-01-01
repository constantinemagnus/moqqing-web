// Spec-compliant ISO-BMFF / fMP4 init + media segment builder for MSE playback.
// Supports AV1 (8-bit & 10-bit HDR), HEVC, H.264, AAC, and Opus.

const TEXT_ENCODER = new TextEncoder();

function ascii4(str) {
  return new Uint8Array([
    str.charCodeAt(0) & 0xff,
    str.charCodeAt(1) & 0xff,
    str.charCodeAt(2) & 0xff,
    str.charCodeAt(3) & 0xff,
  ]);
}

function concatBytes(parts) {
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    total += parts[i].byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

function box(type, ...parts) {
  let size = 8;
  for (let i = 0; i < parts.length; i++) {
    size += parts[i].byteLength;
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, false);
  out.set(ascii4(type), 4);
  let offset = 8;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

function fullBox(type, version, flags, ...parts) {
  const hdr = new Uint8Array([
    version & 0xff,
    (flags >>> 16) & 0xff,
    (flags >>> 8) & 0xff,
    flags & 0xff,
  ]);
  return box(type, hdr, ...parts);
}

function u16(v) {
  return new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
}

function u32(v) {
  return new Uint8Array([
    (v >>> 24) & 0xff,
    (v >>> 16) & 0xff,
    (v >>> 8) & 0xff,
    v & 0xff,
  ]);
}

function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

export function hexToBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof input !== "string" || input.length < 2 || input.length % 2 !== 0) return null;
  const out = new Uint8Array(input.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(input.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return null;
    out[i] = byte;
  }
  return out;
}

// Parse coded dimensions from an av1C record's embedded AV1 Sequence Header OBU (AV1 spec §5.5.1).
export function parseAv1Dimensions(description) {
  const bytes = hexToBytes(description);
  if (!bytes || bytes.length < 6 || bytes[0] !== 0x81) return null;
  return parseAv1SequenceHeaderDimensions(bytes.subarray(4));
}

function parseAv1SequenceHeaderDimensions(obuStream) {
  let pos = 0;
  while (pos < obuStream.length) {
    const hdr = obuStream[pos++];
    if (hdr & 0x80) return null; // forbidden bit
    const obuType = (hdr >> 3) & 0x0f;
    const hasExtension = (hdr >> 2) & 1;
    const hasSize = (hdr >> 1) & 1;
    if (hasExtension) {
      if (pos >= obuStream.length) return null;
      pos++;
    }

    let obuSize = obuStream.length - pos;
    if (hasSize) {
      obuSize = 0;
      let shift = 0;
      let terminated = false;
      for (let i = 0; i < 8 && pos < obuStream.length; i++) {
        const b = obuStream[pos++];
        obuSize += (b & 0x7f) * (2 ** shift);
        shift += 7;
        if (!(b & 0x80)) {
          terminated = true;
          break;
        }
      }
      if (!terminated) return null;
    }

    if (obuType === 1 && pos + obuSize <= obuStream.length) {
      const payload = obuStream.subarray(pos, pos + obuSize);
      let bitPos = 0;
      const totalBits = payload.length * 8;
      const readBits = (n) => {
        if (bitPos + n > totalBits) throw new RangeError("truncated");
        let v = 0;
        for (let i = 0; i < n; i++) {
          const byteIdx = bitPos >> 3;
          const bitIdx = 7 - (bitPos & 7);
          v = v * 2 + ((payload[byteIdx] >> bitIdx) & 1);
          bitPos++;
        }
        return v;
      };
      const skipUvlc = () => {
        let leadingZeros = 0;
        while (readBits(1) === 0) {
          leadingZeros++;
          if (leadingZeros >= 32) return;
        }
        if (leadingZeros > 0) readBits(leadingZeros);
      };

      try {
        readBits(3); // seq_profile
        readBits(1); // still_picture
        const reducedStillPicture = readBits(1);
        if (reducedStillPicture) {
          readBits(5); // seq_level_idx[0]
        } else {
          const timingInfoPresent = readBits(1);
          let decoderModelInfoPresent = 0;
          let bufferDelayLen = 0;
          if (timingInfoPresent) {
            readBits(32); // num_units_in_display_tick
            readBits(32); // time_scale
            if (readBits(1)) skipUvlc(); // equal_picture_interval
            decoderModelInfoPresent = readBits(1);
            if (decoderModelInfoPresent) {
              bufferDelayLen = readBits(5) + 1;
              readBits(32); // num_units_in_decoding_tick
              readBits(5); // buffer_removal_time_length_minus_1
              readBits(5); // frame_presentation_time_length_minus_1
            }
          }
          const initialDisplayDelayPresent = readBits(1);
          const operatingPointsCnt = readBits(5) + 1;
          for (let i = 0; i < operatingPointsCnt; i++) {
            readBits(12); // operating_point_idc
            const seqLevelIdx = readBits(5);
            if (seqLevelIdx > 7) readBits(1); // seq_tier
            if (decoderModelInfoPresent && readBits(1)) {
              readBits(bufferDelayLen); // decoder_buffer_delay
              readBits(bufferDelayLen); // encoder_buffer_delay
              readBits(1); // low_delay_mode_flag
            }
            if (initialDisplayDelayPresent && readBits(1)) {
              readBits(4); // initial_display_delay_minus_1
            }
          }
        }
        const widthBits = readBits(4) + 1;
        const heightBits = readBits(4) + 1;
        const width = readBits(widthBits) + 1;
        const height = readBits(heightBits) + 1;
        if (width > 0 && height > 0) return { width, height };
      } catch {
        return null;
      }
    }
    pos += obuSize;
  }
  return null;
}

// Strip OBU_TEMPORAL_DELIMITER (type 2) and OBU_PADDING (type 15) from an AV1 sample
// per AV1-ISOBMFF §2.4 ("Samples MUST NOT contain temporal delimiter OBUs").
export function sanitizeAv1Sample(payload) {
  let pos = 0;
  let needsStrip = false;
  const spans = [];

  while (pos < payload.length) {
    const start = pos;
    const hdr = payload[pos++];
    if (hdr & 0x80) return payload; // malformed; leave untouched
    const obuType = (hdr >> 3) & 0x0f;
    const hasExtension = (hdr >> 2) & 1;
    const hasSize = (hdr >> 1) & 1;
    if (hasExtension) {
      if (pos >= payload.length) return payload;
      pos++;
    }
    let end = payload.length;
    if (hasSize) {
      let obuSize = 0;
      let shift = 0;
      let terminated = false;
      for (let i = 0; i < 8 && pos < payload.length; i++) {
        const b = payload[pos++];
        obuSize += (b & 0x7f) * (2 ** shift);
        shift += 7;
        if (!(b & 0x80)) {
          terminated = true;
          break;
        }
      }
      if (!terminated || pos + obuSize > payload.length) return payload;
      end = pos + obuSize;
    }

    if (obuType === 2 || obuType === 15) {
      needsStrip = true;
    } else {
      spans.push(payload.subarray(start, end));
    }
    pos = end;
  }

  if (!needsStrip) return payload;
  if (spans.length === 0) return payload;
  if (spans.length === 1) return spans[0];
  return concatBytes(spans);
}

// Extract Sequence Header OBU from an AV1 frame to build a fallback av1C if catalog omits description.
export function buildFallbackAv1C(codec, firstFrame) {
  const parts = String(codec || "").split(".");
  const profile = Number.parseInt(parts[1] ?? "0", 10) || 0;
  const levelTier = parts[2] ?? "08M";
  const level = Number.parseInt(levelTier.slice(0, 2), 10) || 8;
  const tier = levelTier.endsWith("H") ? 1 : 0;
  const bitDepth = Number.parseInt(parts[3] ?? "08", 10) || 8;
  const highBitdepth = bitDepth >= 10 ? 1 : 0;
  const twelveBit = bitDepth >= 12 ? 1 : 0;

  let seqObu = new Uint8Array(0);
  if (firstFrame) {
    let pos = 0;
    while (pos < firstFrame.length) {
      const start = pos;
      const hdr = firstFrame[pos++];
      if (hdr & 0x80) break;
      const obuType = (hdr >> 3) & 0x0f;
      const hasExtension = (hdr >> 2) & 1;
      const hasSize = (hdr >> 1) & 1;
      if (hasExtension) pos++;
      let end = firstFrame.length;
      if (hasSize) {
        let obuSize = 0;
        let shift = 0;
        for (let i = 0; i < 8 && pos < firstFrame.length; i++) {
          const b = firstFrame[pos++];
          obuSize += (b & 0x7f) * (2 ** shift);
          shift += 7;
          if (!(b & 0x80)) break;
        }
        end = pos + obuSize;
      }
      if (obuType === 1 && end <= firstFrame.length) {
        seqObu = firstFrame.subarray(start, end);
        break;
      }
      pos = end;
    }
  }

  const header = new Uint8Array([
    0x81, // marker(1)=1, version(7)=1
    ((profile & 0x07) << 5) | (level & 0x1f),
    ((tier & 0x01) << 7) | (highBitdepth << 6) | (twelveBit << 5) | (1 << 3) | (1 << 2), // 4:2:0 default
    0x00,
  ]);
  return concatBytes([header, seqObu]);
}

function isValidLengthPrefixedNalus(data, lengthSize = 4) {
  if (data.length < lengthSize + 1) return false;
  let pos = 0;
  let count = 0;
  while (pos < data.length) {
    if (pos + lengthSize > data.length) return false;
    let len = 0;
    for (let i = 0; i < lengthSize; i++) {
      len = len * 256 + data[pos + i];
    }
    pos += lengthSize;
    if (len === 0 || pos + len > data.length) return false;
    pos += len;
    count++;
  }
  return count > 0 && pos === data.length;
}

function startsWithAnnexB(data) {
  return (
    (data.length >= 4 && data[0] === 0 && data[1] === 0 && data[2] === 0 && data[3] === 1) ||
    (data.length >= 3 && data[0] === 0 && data[1] === 0 && data[2] === 1)
  );
}

export function splitAnnexBNalus(data) {
  const nalus = [];
  let i = 0;
  let start = -1;
  while (i < data.length) {
    let scLen = 0;
    if (i + 3 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) {
      scLen = 4;
    } else if (i + 2 < data.length && data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      scLen = 3;
    }
    if (scLen > 0) {
      if (start >= 0 && i > start) {
        nalus.push(data.subarray(start, i));
      }
      i += scLen;
      start = i;
    } else {
      i++;
    }
  }
  if (start >= 0 && start < data.length) {
    nalus.push(data.subarray(start));
  }
  return nalus;
}

function lengthPrefixNalus(nalus) {
  let total = 0;
  for (let i = 0; i < nalus.length; i++) {
    total += 4 + nalus[i].byteLength;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let pos = 0;
  for (let i = 0; i < nalus.length; i++) {
    const n = nalus[i];
    view.setUint32(pos, n.byteLength, false);
    pos += 4;
    out.set(n, pos);
    pos += n.byteLength;
  }
  return out;
}

// Normalize H.264 / HEVC sample into 4-byte length-prefixed NALUs (AVCC / HVCC).
// Strips AUD NALUs (and out-of-band param sets when stripParamSets is true).
export function normalizeNaluSample(data, family, stripParamSets = false) {
  if (!startsWithAnnexB(data) || isValidLengthPrefixedNalus(data, 4)) {
    return data;
  }
  const nalus = splitAnnexBNalus(data);
  if (nalus.length === 0) return data;

  const filtered = [];
  for (let i = 0; i < nalus.length; i++) {
    const n = nalus[i];
    if (n.byteLength === 0) continue;
    if (family === "h264") {
      const naluType = n[0] & 0x1f;
      if (naluType === 9) continue; // AUD
      if (stripParamSets && (naluType === 7 || naluType === 8)) continue; // SPS/PPS
    } else if (family === "hevc") {
      const naluType = (n[0] >> 1) & 0x3f;
      if (naluType === 35) continue; // AUD
      if (stripParamSets && (naluType === 32 || naluType === 33 || naluType === 34)) continue; // VPS/SPS/PPS
    }
    filtered.push(n);
  }
  return filtered.length > 0 ? lengthPrefixNalus(filtered) : lengthPrefixNalus(nalus);
}

// Synthesize avcC from Annex-B SPS/PPS if catalog omits description.
export function buildAvcCFromAnnexB(frameData) {
  const nalus = splitAnnexBNalus(frameData);
  const sps = [];
  const pps = [];
  for (const n of nalus) {
    if (n.byteLength === 0) continue;
    const t = n[0] & 0x1f;
    if (t === 7) sps.push(n);
    else if (t === 8) pps.push(n);
  }
  if (sps.length === 0 || pps.length === 0 || sps[0].byteLength < 4) return null;
  const parts = [
    new Uint8Array([1, sps[0][1], sps[0][2], sps[0][3], 0xff, 0xe0 | (sps.length & 0x1f)]),
  ];
  for (const s of sps) {
    parts.push(u16(s.byteLength), s);
  }
  parts.push(new Uint8Array([pps.length & 0xff]));
  for (const p of pps) {
    parts.push(u16(p.byteLength), p);
  }
  return concatBytes(parts);
}

// Synthesize minimal valid hvcC from Annex-B VPS/SPS/PPS if catalog omits description.
export function buildHvcCFromAnnexB(frameData) {
  const nalus = splitAnnexBNalus(frameData);
  const vps = [];
  const sps = [];
  const pps = [];
  for (const n of nalus) {
    if (n.byteLength < 2) continue;
    const t = (n[0] >> 1) & 0x3f;
    if (t === 32) vps.push(n);
    else if (t === 33) sps.push(n);
    else if (t === 34) pps.push(n);
  }
  if (sps.length === 0 || pps.length === 0) return null;

  // Parse basic profile_tier_level from SPS (remove emulation prevention bytes first).
  const rbsp = [];
  const rawSps = sps[0];
  for (let i = 2; i < rawSps.length; i++) {
    if (i >= 4 && rawSps[i] === 0x03 && rawSps[i - 1] === 0x00 && rawSps[i - 2] === 0x00) {
      continue;
    }
    rbsp.push(rawSps[i]);
  }
  // rbsp[0]: sps_video_parameter_set_id(4), sps_max_sub_layers_minus1(3), sps_temporal_id_nesting_flag(1)
  const maxSubLayersMinus1 = rbsp.length > 0 ? (rbsp[0] >> 1) & 0x07 : 0;
  const temporalNesting = rbsp.length > 0 ? rbsp[0] & 0x01 : 1;
  // general_profile_tier_level starts at rbsp[1] (12 bytes: 1 + 4 + 6 + 1)
  const ptl = new Uint8Array(12);
  for (let i = 0; i < 12 && i + 1 < rbsp.length; i++) {
    ptl[i] = rbsp[i + 1];
  }

  const arrays = [];
  if (vps.length > 0) arrays.push([32, vps]);
  arrays.push([33, sps], [34, pps]);

  const header = new Uint8Array(23);
  header[0] = 1; // configurationVersion
  header.set(ptl, 1); // bytes 1..12: profile_space/tier/idc, compat flags, constraint flags, level_idc
  header[13] = 0xf0; // min_spatial_segmentation_idc (12 bits) = 0
  header[14] = 0x00;
  header[15] = 0xfc; // parallelismType = 0
  header[16] = 0xfd; // chromaFormat = 1 (4:2:0)
  header[17] = 0xf8; // bitDepthLumaMinus8 = 0 (decoder parses true bit depth from SPS)
  header[18] = 0xf8; // bitDepthChromaMinus8 = 0
  header[19] = 0x00; // avgFrameRate = 0
  header[20] = 0x00;
  header[21] = ((maxSubLayersMinus1 + 1) << 3) | (temporalNesting << 2) | 3; // lengthSizeMinusOne = 3 (4 bytes)
  header[22] = arrays.length;

  const parts = [header];
  for (const [naluType, list] of arrays) {
    parts.push(new Uint8Array([0x80 | (naluType & 0x3f)]), u16(list.length));
    for (const n of list) {
      parts.push(u16(n.byteLength), n);
    }
  }
  return concatBytes(parts);
}

// Strip 7-byte (or 9-byte CRC) ADTS header from an AAC frame if present.
export function sanitizeAacSample(data) {
  if (data.length >= 7 && data[0] === 0xff && (data[1] & 0xf6) === 0xf0) {
    const frameLength = ((data[3] & 0x03) << 11) | (data[4] << 3) | ((data[5] & 0xe0) >>> 5);
    const headerLen = data[1] & 0x01 ? 7 : 9;
    if (frameLength === data.length && data.length > headerLen) {
      return data.subarray(headerLen);
    }
  }
  return data;
}

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

export function buildFallbackAacAsc(sampleRate, channels) {
  const srIdx = AAC_SAMPLE_RATES.indexOf(sampleRate);
  const freqIdx = srIdx >= 0 ? srIdx : 3; // default 48000
  const ch = Math.max(1, Math.min(channels || 2, 7));
  const objectType = 2; // AAC-LC
  return new Uint8Array([
    ((objectType & 0x1f) << 3) | ((freqIdx >>> 1) & 0x07),
    ((freqIdx & 0x01) << 7) | ((ch & 0x0f) << 3),
  ]);
}

export function aacSamplesPerFrame(ascBytes) {
  // GASpecificConfig bit 0 (right after 16-bit header for standard AAC-LC) is frameLengthFlag (0=1024, 1=960)
  if (ascBytes && ascBytes.length >= 2) {
    const frameLengthFlag = (ascBytes[1] >>> 2) & 1;
    if (frameLengthFlag === 1) return 960;
  }
  return 1024;
}

// Parse exact Opus packet duration in 48 kHz samples from TOC byte (RFC 6716 §3.1).
const OPUS_CONFIG_SAMPLES = [
  480, 960, 1920, 2880, // 0..3 SILK NB
  480, 960, 1920, 2880, // 4..7 SILK MB
  480, 960, 1920, 2880, // 8..11 SILK WB
  480, 960,             // 12..13 Hybrid SWB
  480, 960,             // 14..15 Hybrid FB
  120, 240, 480, 960,   // 16..19 CELT NB
  120, 240, 480, 960,   // 20..23 CELT WB
  120, 240, 480, 960,   // 24..27 CELT SWB
  120, 240, 480, 960,   // 28..31 CELT FB
];

export function opusPacketSamples(payload) {
  if (!payload || payload.length < 1) return 960;
  const toc = payload[0];
  const cfg = (toc >>> 3) & 0x1f;
  const code = toc & 0x03;
  const perFrame = OPUS_CONFIG_SAMPLES[cfg] || 960;
  if (code === 0) return perFrame;
  if (code === 1 || code === 2) return perFrame * 2;
  if (payload.length < 2) return perFrame;
  const count = payload[1] & 0x3f;
  return perFrame * (count || 1);
}

// Convert OpusHead (little-endian Ogg header) or bare params into ISO-BMFF dOps payload (big-endian).
export function buildOpusDops(description, channels = 2, inputSampleRate = 48000) {
  const bytes = hexToBytes(description);
  // Check for "OpusHead" magic (0x4f70757348656164)
  if (
    bytes &&
    bytes.length >= 19 &&
    bytes[0] === 0x4f && bytes[1] === 0x70 && bytes[2] === 0x75 && bytes[3] === 0x73 &&
    bytes[4] === 0x48 && bytes[5] === 0x65 && bytes[6] === 0x61 && bytes[7] === 0x64
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const outChannels = bytes[9];
    const preSkip = view.getUint16(10, true);
    const inRate = view.getUint32(12, true);
    const gain = view.getInt16(16, true);
    const mappingFamily = bytes[18];
    const extra = mappingFamily !== 0 && bytes.length > 19 ? bytes.subarray(19) : new Uint8Array(0);
    const out = new Uint8Array(11 + extra.byteLength);
    const ov = new DataView(out.buffer);
    out[0] = 0; // Version
    out[1] = outChannels;
    ov.setUint16(2, preSkip, false);
    ov.setUint32(4, inRate, false);
    ov.setInt16(8, gain, false);
    out[10] = mappingFamily;
    if (extra.byteLength > 0) out.set(extra, 11);
    return out;
  }
  // If already a raw dOps payload (version byte 0, length >= 11)
  if (bytes && bytes.length >= 11 && bytes[0] === 0 && bytes[1] >= 1 && bytes[1] <= 8) {
    return bytes;
  }
  const out = new Uint8Array(11);
  const ov = new DataView(out.buffer);
  out[0] = 0;
  out[1] = Math.max(1, Math.min(channels || 2, 8));
  ov.setUint16(2, 312, false); // standard Opus pre-skip at 48kHz
  ov.setUint32(4, inputSampleRate || 48000, false);
  ov.setInt16(8, 0, false);
  out[10] = 0;
  return out;
}

function buildEsdsBox(ascBytes, bitrate = 256000) {
  const ascLen = ascBytes.byteLength;
  const decConfigLen = 13 + 2 + ascLen;
  const esDescLen = 3 + 2 + decConfigLen + 3;

  const out = new Uint8Array(2 + esDescLen);
  const view = new DataView(out.buffer);
  let p = 0;
  // ES_Descriptor (tag 0x03)
  out[p++] = 0x03;
  out[p++] = esDescLen;
  view.setUint16(p, 1, false); p += 2; // ES_ID
  out[p++] = 0x00; // flags
  // DecoderConfigDescriptor (tag 0x04)
  out[p++] = 0x04;
  out[p++] = decConfigLen;
  out[p++] = 0x40; // objectTypeIndication: MPEG-4 Audio
  out[p++] = 0x15; // streamType=5 (audio), upstream=0, reserved=1
  out[p++] = 0x00; out[p++] = 0x00; out[p++] = 0x00; // bufferSizeDB
  const br = Math.max(0, Math.round(bitrate || 256000));
  view.setUint32(p, br, false); p += 4; // maxBitrate
  view.setUint32(p, br, false); p += 4; // avgBitrate
  // DecoderSpecificInfo (tag 0x05)
  out[p++] = 0x05;
  out[p++] = ascLen;
  out.set(ascBytes, p); p += ascLen;
  // SLConfigDescriptor (tag 0x06)
  out[p++] = 0x06;
  out[p++] = 0x01;
  out[p++] = 0x02;

  return fullBox("esds", 0, 0, out);
}

function buildColrBox(color) {
  if (!color) return null;
  const hasAny =
    color.primaries !== undefined ||
    color.transfer !== undefined ||
    color.matrix !== undefined ||
    color.range !== undefined;
  if (!hasAny) return null;

  const payload = new Uint8Array(11);
  const view = new DataView(payload.buffer);
  payload.set(ascii4("nclx"), 0);
  view.setUint16(4, color.primaries ?? 2, false);
  view.setUint16(6, color.transfer ?? 2, false);
  view.setUint16(8, color.matrix ?? 2, false);
  payload[10] = color.range === "full" ? 0x80 : 0x00;
  return box("colr", payload);
}

function buildMdcvBox(mastering) {
  if (!mastering) return null;
  const payload = new Uint8Array(24);
  const view = new DataView(payload.buffer);
  const c = (v) => Math.max(0, Math.min(50000, Math.round(v * 50000)));
  // ISO-BMFF / SMPTE ST 2086 order: Green, Blue, Red, White
  view.setUint16(0, c(mastering.green.x), false);
  view.setUint16(2, c(mastering.green.y), false);
  view.setUint16(4, c(mastering.blue.x), false);
  view.setUint16(6, c(mastering.blue.y), false);
  view.setUint16(8, c(mastering.red.x), false);
  view.setUint16(10, c(mastering.red.y), false);
  view.setUint16(12, c(mastering.white.x), false);
  view.setUint16(14, c(mastering.white.y), false);
  view.setUint32(16, Math.max(0, Math.round(mastering.maxLuminance * 10000)), false);
  view.setUint32(20, Math.max(0, Math.round(mastering.minLuminance * 10000)), false);
  return box("mdcv", payload);
}

function buildClliBox(contentLight) {
  if (!contentLight) return null;
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setUint16(0, Math.max(0, Math.min(65535, Math.round(contentLight.maxCll))), false);
  view.setUint16(2, Math.max(0, Math.min(65535, Math.round(contentLight.maxFall))), false);
  return box("clli", payload);
}

function buildMvhdBox() {
  const b = new Uint8Array(96);
  const v = new DataView(b.buffer);
  v.setUint32(8, 1000, false); // timescale
  v.setUint32(16, 0x00010000, false); // rate 1.0
  v.setUint16(20, 0x0100, false); // volume 1.0
  v.setUint32(32, 0x00010000, false); // matrix[0]
  v.setUint32(48, 0x00010000, false); // matrix[4]
  v.setUint32(64, 0x40000000, false); // matrix[8]
  v.setUint32(92, 2, false); // next_track_ID
  return fullBox("mvhd", 0, 0, b);
}

function buildTkhdBox(trackId, width, height, isAudio) {
  const b = new Uint8Array(80);
  const v = new DataView(b.buffer);
  v.setUint32(8, trackId, false);
  if (isAudio) {
    v.setUint16(32, 0x0100, false); // volume 1.0
  }
  v.setUint32(36, 0x00010000, false);
  v.setUint32(52, 0x00010000, false);
  v.setUint32(68, 0x40000000, false);
  v.setUint32(72, ((width & 0xffff) << 16) >>> 0, false);
  v.setUint32(76, ((height & 0xffff) << 16) >>> 0, false);
  return fullBox("tkhd", 0, 0x000003, b);
}

function buildMdhdBox(timescale) {
  const b = new Uint8Array(20);
  const v = new DataView(b.buffer);
  v.setUint32(8, timescale >>> 0, false);
  v.setUint16(16, 0x55c4, false); // 'und'
  return fullBox("mdhd", 0, 0, b);
}

function buildHdlrBox(handlerType, name) {
  const nameBytes = TEXT_ENCODER.encode(`${name}\0`);
  const b = new Uint8Array(20 + nameBytes.byteLength);
  b.set(ascii4(handlerType), 4);
  b.set(nameBytes, 20);
  return fullBox("hdlr", 0, 0, b);
}

function buildDinfBox() {
  const urlBox = fullBox("url ", 0, 0x000001);
  const dref = fullBox("dref", 0, 0, u32(1), urlBox);
  return box("dinf", dref);
}

function buildEmptyStbl(sampleEntry) {
  const stsd = fullBox("stsd", 0, 0, u32(1), sampleEntry);
  const stts = fullBox("stts", 0, 0, u32(0));
  const stsc = fullBox("stsc", 0, 0, u32(0));
  const stsz = fullBox("stsz", 0, 0, u32(0), u32(0));
  const stco = fullBox("stco", 0, 0, u32(0));
  return box("stbl", stsd, stts, stsc, stsz, stco);
}

function buildMvexBox(trackId) {
  const trex = fullBox("trex", 0, 0, u32(trackId), u32(1), u32(0), u32(0), u32(0));
  return box("mvex", trex);
}

export function classifyVideoCodec(codec) {
  const c = String(codec || "");
  if (c.startsWith("av01")) return "av1";
  if (c.startsWith("hvc1") || c.startsWith("hev1")) return "hevc";
  if (c.startsWith("avc1") || c.startsWith("avc3")) return "h264";
  return "unknown";
}

export function classifyAudioCodec(codec) {
  const c = String(codec || "").toLowerCase();
  if (c.startsWith("mp4a")) return "aac";
  if (c === "opus") return "opus";
  return "unknown";
}

export function buildVideoInitSegment({
  trackId = 1,
  timescale = 1_000_000,
  codec,
  description,
  codedWidth,
  codedHeight,
  displayAspectWidth,
  displayAspectHeight,
  color,
  firstKeyframe,
}) {
  const family = classifyVideoCodec(codec);
  let descBytes = hexToBytes(description);
  let width = codedWidth || 0;
  let height = codedHeight || 0;
  let sampleEntryType;
  let configBox;
  const brands = ["isom", "iso6", "cmfc", "mp41"];

  if (family === "av1") {
    if (!descBytes || descBytes.length < 4) {
      descBytes = buildFallbackAv1C(codec, firstKeyframe);
    }
    if (!width || !height) {
      const parsed = parseAv1Dimensions(descBytes);
      if (parsed) {
        width = parsed.width;
        height = parsed.height;
      }
    }
    sampleEntryType = "av01";
    configBox = box("av1C", descBytes);
    brands.push("av01");
  } else if (family === "hevc") {
    if (!descBytes && firstKeyframe) {
      descBytes = buildHvcCFromAnnexB(firstKeyframe);
    }
    if (!descBytes) {
      throw new Error("Missing HEVC configuration (hvcC)");
    }
    sampleEntryType = codec.startsWith("hev1") ? "hev1" : "hvc1";
    configBox = box("hvcC", descBytes);
    brands.push(sampleEntryType);
  } else if (family === "h264") {
    if (!descBytes && firstKeyframe) {
      descBytes = buildAvcCFromAnnexB(firstKeyframe);
    }
    if (!descBytes) {
      throw new Error("Missing H.264 configuration (avcC)");
    }
    sampleEntryType = codec.startsWith("avc3") ? "avc3" : "avc1";
    configBox = box("avcC", descBytes);
    brands.push(sampleEntryType);
  } else {
    throw new Error(`Unsupported video codec for native MSE player: ${codec}`);
  }

  width = width || 1920;
  height = height || 1080;

  // VisualSampleEntry fixed header (78 bytes)
  const vse = new Uint8Array(78);
  const v = new DataView(vse.buffer);
  v.setUint16(6, 1, false); // data_reference_index
  v.setUint16(24, width, false);
  v.setUint16(26, height, false);
  v.setUint32(28, 0x00480000, false); // horizresolution 72 dpi
  v.setUint32(32, 0x00480000, false); // vertresolution 72 dpi
  v.setUint16(40, 1, false); // frame_count
  v.setUint16(74, 0x0018, false); // depth 24
  v.setInt16(76, -1, false); // pre_defined -1

  const childBoxes = [configBox];
  if (displayAspectWidth && displayAspectHeight) {
    const num = displayAspectWidth * height;
    const den = displayAspectHeight * width;
    if (num !== den && num > 0 && den > 0) {
      const g = gcd(num, den);
      childBoxes.push(box("pasp", u32(num / g), u32(den / g)));
    }
  }
  const colr = buildColrBox(color);
  if (colr) childBoxes.push(colr);
  const mdcv = buildMdcvBox(color?.mastering);
  if (mdcv) childBoxes.push(mdcv);
  const clli = buildClliBox(color?.contentLight);
  if (clli) childBoxes.push(clli);

  const sampleEntry = box(sampleEntryType, vse, ...childBoxes);
  const vmhd = fullBox("vmhd", 0, 0x000001, new Uint8Array(8));
  const minf = box("minf", vmhd, buildDinfBox(), buildEmptyStbl(sampleEntry));
  const mdia = box("mdia", buildMdhdBox(timescale), buildHdlrBox("vide", "VideoHandler"), minf);
  const trak = box("trak", buildTkhdBox(trackId, width, height, false), mdia);
  const moov = box("moov", buildMvhdBox(), trak, buildMvexBox(trackId));
  const ftyp = box("ftyp", ascii4("isom"), u32(0x200), ...brands.map(ascii4));

  return {
    initSegment: concatBytes([ftyp, moov]),
    width,
    height,
    family,
    mimeType: `video/mp4; codecs="${codec}"`,
  };
}

export function buildAudioInitSegment({
  trackId = 1,
  codec,
  description,
  sampleRate = 48000,
  numberOfChannels = 2,
  bitrate = 128000,
}) {
  const family = classifyAudioCodec(codec);
  let timescale;
  let sampleEntryType;
  let configBox;
  let mimeCodec;
  let entryChannels = numberOfChannels || 2;
  let entryRate = sampleRate || 48000;
  let ascBytes = null;

  if (family === "aac") {
    ascBytes = hexToBytes(description) || buildFallbackAacAsc(entryRate, entryChannels);
    timescale = entryRate;
    sampleEntryType = "mp4a";
    configBox = buildEsdsBox(ascBytes, bitrate);
    mimeCodec = codec;
  } else if (family === "opus") {
    const dops = buildOpusDops(description, entryChannels, entryRate);
    entryChannels = dops[1];
    entryRate = 48000;
    timescale = 48000;
    sampleEntryType = "Opus";
    configBox = box("dOps", dops);
    mimeCodec = "opus";
  } else {
    throw new Error(`Unsupported audio codec for native MSE player: ${codec}`);
  }

  // AudioSampleEntry fixed header (28 bytes)
  const ase = new Uint8Array(28);
  const v = new DataView(ase.buffer);
  v.setUint16(6, 1, false); // data_reference_index
  v.setUint16(16, entryChannels, false);
  v.setUint16(18, 16, false); // sampleSize
  v.setUint32(24, ((Math.min(entryRate, 65535) & 0xffff) << 16) >>> 0, false);

  const sampleEntry = box(sampleEntryType, ase, configBox);
  const smhd = fullBox("smhd", 0, 0, new Uint8Array(4));
  const minf = box("minf", smhd, buildDinfBox(), buildEmptyStbl(sampleEntry));
  const mdia = box("mdia", buildMdhdBox(timescale), buildHdlrBox("soun", "SoundHandler"), minf);
  const trak = box("trak", buildTkhdBox(trackId, 0, 0, true), mdia);
  const moov = box("moov", buildMvhdBox(), trak, buildMvexBox(trackId));
  const ftyp = box("ftyp", ascii4("isom"), u32(0x200), ascii4("isom"), ascii4("iso6"), ascii4("cmfc"), ascii4("mp41"));

  return {
    initSegment: concatBytes([ftyp, moov]),
    timescale,
    family,
    ascBytes,
    mimeType: `audio/mp4; codecs="${mimeCodec}"`,
  };
}

export const SAMPLE_FLAGS_SYNC = 0x02000000;
export const SAMPLE_FLAGS_NON_SYNC = 0x01010000;

export function buildMediaSegment({
  sequenceNumber,
  trackId = 1,
  baseDecodeTime,
  samples,
}) {
  const sampleCount = samples.length;
  let hasCto = false;
  let mdatPayloadSize = 0;
  for (let i = 0; i < sampleCount; i++) {
    if (samples[i].cto) hasCto = true;
    mdatPayloadSize += samples[i].data.byteLength;
  }

  const mfhd = fullBox("mfhd", 0, 0, u32(sequenceNumber >>> 0));
  const tfhd = fullBox("tfhd", 0, 0x020000, u32(trackId)); // default-base-is-moof

  const tfdtBody = new Uint8Array(8);
  const tfdtView = new DataView(tfdtBody.buffer);
  const bdt = BigInt(Math.max(0, Math.round(baseDecodeTime)));
  tfdtView.setUint32(0, Number((bdt >> 32n) & 0xffffffffn), false);
  tfdtView.setUint32(4, Number(bdt & 0xffffffffn), false);
  const tfdt = fullBox("tfdt", 1, 0, tfdtBody);

  const entrySize = hasCto ? 16 : 12;
  const trunVersion = hasCto ? 1 : 0;
  const trunFlags = hasCto ? 0x000f01 : 0x000701;
  const trunBody = new Uint8Array(8 + sampleCount * entrySize);
  const trunView = new DataView(trunBody.buffer);
  trunView.setUint32(0, sampleCount, false);
  // data_offset at byte 4 will be patched once moof size is known
  let p = 8;
  for (let i = 0; i < sampleCount; i++) {
    const s = samples[i];
    trunView.setUint32(p, Math.max(1, Math.round(s.duration)) >>> 0, false); p += 4;
    trunView.setUint32(p, s.data.byteLength >>> 0, false); p += 4;
    trunView.setUint32(p, (s.flags ?? SAMPLE_FLAGS_SYNC) >>> 0, false); p += 4;
    if (hasCto) {
      trunView.setInt32(p, Math.round(s.cto || 0), false); p += 4;
    }
  }
  const trun = fullBox("trun", trunVersion, trunFlags, trunBody);
  const traf = box("traf", tfhd, tfdt, trun);
  const moof = box("moof", mfhd, traf);

  // Patch trun data_offset = moof.byteLength + 8 (mdat header size)
  // moof(8) + mfhd(16) + traf(8) + tfhd(16) + tfdt(20) + trunHeader(12) + sampleCount(4) = 84
  const trunDataOffsetPos = 8 + mfhd.byteLength + 8 + tfhd.byteLength + tfdt.byteLength + 12 + 4;
  new DataView(moof.buffer).setInt32(trunDataOffsetPos, moof.byteLength + 8, false);

  const out = new Uint8Array(moof.byteLength + 8 + mdatPayloadSize);
  out.set(moof, 0);
  const mdatPos = moof.byteLength;
  const outView = new DataView(out.buffer);
  outView.setUint32(mdatPos, 8 + mdatPayloadSize, false);
  out.set(ascii4("mdat"), mdatPos + 4);
  let dp = mdatPos + 8;
  for (let i = 0; i < sampleCount; i++) {
    out.set(samples[i].data, dp);
    dp += samples[i].data.byteLength;
  }
  return out;
}
