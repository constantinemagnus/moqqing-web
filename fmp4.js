// Spec-compliant ISO-BMFF / fMP4 init + media segment builder & CMAF/bitstream parser for MSE.
// Supports AV1 (8-bit & 10-bit SDR/HDR10/HLG), HEVC (8/10-bit HVCC & Annex-B), H.264, AAC, and Opus.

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

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.bitPos = 0;
    this.totalBits = bytes.byteLength * 8;
  }

  readBits(n) {
    if (n === 0) return 0;
    if (this.bitPos + n > this.totalBits) throw new RangeError("BitReader truncated");
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      v = v * 2 + ((this.bytes[byteIdx] >> bitIdx) & 1);
      this.bitPos++;
    }
    return v;
  }

  skipBits(n) {
    if (this.bitPos + n > this.totalBits) throw new RangeError("BitReader truncated");
    this.bitPos += n;
  }

  readUe() {
    let zeros = 0;
    while (this.readBits(1) === 0) {
      zeros++;
      if (zeros > 31) throw new RangeError("Invalid Exp-Golomb code");
    }
    if (zeros === 0) return 0;
    return (2 ** zeros) - 1 + this.readBits(zeros);
  }

  readSe() {
    const u = this.readUe();
    return (u & 1) ? (u + 1) / 2 : -(u / 2);
  }

  skipUvlc() {
    let zeros = 0;
    while (this.readBits(1) === 0) {
      zeros++;
      if (zeros >= 32) return;
    }
    if (zeros > 0) this.skipBits(zeros);
  }
}

function removeEmulationPreventionBytes(nalu, headerBytes) {
  const out = [];
  for (let i = headerBytes; i < nalu.length; i++) {
    if (i >= headerBytes + 2 && nalu[i] === 0x03 && nalu[i - 1] === 0x00 && nalu[i - 2] === 0x00) {
      continue;
    }
    out.push(nalu[i]);
  }
  return new Uint8Array(out);
}

// ---------- AV1 Sequence Header & Codec String Parsing (AV1 spec §5.5.1–§5.5.2) ----------

export function mergeColorMetadata(...sources) {
  const out = {};
  for (const src of sources) {
    if (!src) continue;
    if (out.primaries === undefined && src.primaries !== undefined && src.primaries !== 2) {
      out.primaries = src.primaries;
    }
    if (out.transfer === undefined && src.transfer !== undefined && src.transfer !== 2) {
      out.transfer = src.transfer;
    }
    if (out.matrix === undefined && src.matrix !== undefined && src.matrix !== 2) {
      out.matrix = src.matrix;
    }
    if (out.range === undefined && (src.range === "full" || src.range === "limited")) {
      out.range = src.range;
    }
    if (out.mastering === undefined && src.mastering) {
      out.mastering = src.mastering;
    }
    if (out.contentLight === undefined && src.contentLight) {
      out.contentLight = src.contentLight;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function parseAv1CodecStringColor(codec) {
  // Extended AV1 codec string: av01.P.LLT.DD[.M[.CCC[.CP[.TC[.MC[.F]]]]]]
  const parts = String(codec || "").split(".");
  if (parts[0] !== "av01" || parts.length < 9) return null;
  const primaries = Number.parseInt(parts[6], 10);
  const transfer = Number.parseInt(parts[7], 10);
  const matrix = Number.parseInt(parts[8], 10);
  if (!Number.isFinite(primaries) || !Number.isFinite(transfer) || !Number.isFinite(matrix)) {
    return null;
  }
  const rangeBit = parts.length >= 10 ? Number.parseInt(parts[9], 10) : NaN;
  const out = { primaries, transfer, matrix };
  if (rangeBit === 1) out.range = "full";
  else if (rangeBit === 0) out.range = "limited";
  return out;
}

export function parseAv1SequenceHeader(obuStream) {
  if (!obuStream || obuStream.byteLength < 4) return null;
  let pos = 0;
  while (pos < obuStream.length) {
    const start = pos;
    const hdr = obuStream[pos++];
    if (hdr & 0x80) return null;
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
      const rawObu = obuStream.subarray(start, pos + obuSize);
      const payload = obuStream.subarray(pos, pos + obuSize);
      const br = new BitReader(payload);
      try {
        const seqProfile = br.readBits(3);
        br.readBits(1); // still_picture
        const reducedStillPicture = br.readBits(1);
        let seqLevelIdx0 = 0;
        let seqTier0 = 0;
        if (reducedStillPicture) {
          seqLevelIdx0 = br.readBits(5);
        } else {
          const timingInfoPresent = br.readBits(1);
          let decoderModelInfoPresent = 0;
          let bufferDelayLen = 0;
          if (timingInfoPresent) {
            br.skipBits(64); // num_units_in_display_tick + time_scale
            if (br.readBits(1)) br.skipUvlc(); // equal_picture_interval
            decoderModelInfoPresent = br.readBits(1);
            if (decoderModelInfoPresent) {
              bufferDelayLen = br.readBits(5) + 1;
              br.skipBits(42); // num_units_in_decoding_tick(32) + buffer_removal(5) + frame_presentation(5)
            }
          }
          const initialDisplayDelayPresent = br.readBits(1);
          const operatingPointsCnt = br.readBits(5) + 1;
          for (let i = 0; i < operatingPointsCnt; i++) {
            br.skipBits(12); // operating_point_idc
            const lvl = br.readBits(5);
            const tier = lvl > 7 ? br.readBits(1) : 0;
            if (i === 0) {
              seqLevelIdx0 = lvl;
              seqTier0 = tier;
            }
            if (decoderModelInfoPresent && br.readBits(1)) {
              br.skipBits(bufferDelayLen * 2 + 1);
            }
            if (initialDisplayDelayPresent && br.readBits(1)) {
              br.skipBits(4);
            }
          }
        }

        const widthBits = br.readBits(4) + 1;
        const heightBits = br.readBits(4) + 1;
        const width = br.readBits(widthBits) + 1;
        const height = br.readBits(heightBits) + 1;
        if (width <= 0 || height <= 0) return null;

        // Parse remaining sequence header fields up to color_config()
        let highBitdepth = 0;
        let twelveBit = 0;
        let monochrome = 0;
        let subsamplingX = 1;
        let subsamplingY = 1;
        let chromaSamplePosition = 0;
        let color = null;

        try {
          if (!reducedStillPicture) {
            const frameIdNumbersPresent = br.readBits(1);
            if (frameIdNumbersPresent) br.skipBits(7);
          }
          br.skipBits(3); // use_128x128_superblock, enable_filter_intra, enable_intra_edge_filter
          if (!reducedStillPicture) {
            br.skipBits(4); // interintra, masked, warped, dual_filter
            const enableOrderHint = br.readBits(1);
            if (enableOrderHint) br.skipBits(2);
            const seqChooseSct = br.readBits(1);
            const seqForceSct = seqChooseSct ? 2 : br.readBits(1);
            if (seqForceSct > 0) {
              const seqChooseImv = br.readBits(1);
              if (!seqChooseImv) br.skipBits(1);
            }
            if (enableOrderHint) br.skipBits(3);
          }
          br.skipBits(3); // enable_superres, enable_cdef, enable_restoration

          // color_config()
          highBitdepth = br.readBits(1);
          let bitDepth = highBitdepth ? 10 : 8;
          if (seqProfile === 2 && highBitdepth) {
            twelveBit = br.readBits(1);
            bitDepth = twelveBit ? 12 : 10;
          }
          monochrome = seqProfile === 1 ? 0 : br.readBits(1);
          const colorDescPresent = br.readBits(1);
          let primaries = 2;
          let transfer = 2;
          let matrix = 2;
          if (colorDescPresent) {
            primaries = br.readBits(8);
            transfer = br.readBits(8);
            matrix = br.readBits(8);
          }
          let fullRange = 0;
          if (monochrome) {
            fullRange = br.readBits(1);
            subsamplingX = 1;
            subsamplingY = 1;
            chromaSamplePosition = 0;
          } else if (primaries === 1 && transfer === 13 && matrix === 0) {
            fullRange = 1;
            subsamplingX = 0;
            subsamplingY = 0;
            chromaSamplePosition = 0;
          } else {
            fullRange = br.readBits(1);
            if (seqProfile === 0) {
              subsamplingX = 1;
              subsamplingY = 1;
            } else if (seqProfile === 1) {
              subsamplingX = 0;
              subsamplingY = 0;
            } else if (bitDepth === 12) {
              subsamplingX = br.readBits(1);
              subsamplingY = subsamplingX ? br.readBits(1) : 0;
            } else {
              subsamplingX = 1;
              subsamplingY = 0;
            }
            if (subsamplingX && subsamplingY) {
              chromaSamplePosition = br.readBits(2);
            }
          }
          if (colorDescPresent) {
            color = {
              primaries,
              transfer,
              matrix,
              range: fullRange ? "full" : "limited",
            };
          }
        } catch {
          // Keep parsed dimensions/profile/level even if trailing bits were truncated
        }

        return {
          rawObu,
          seqProfile,
          seqLevelIdx0,
          seqTier0,
          width,
          height,
          highBitdepth,
          twelveBit,
          monochrome,
          subsamplingX,
          subsamplingY,
          chromaSamplePosition,
          color,
        };
      } catch {
        return null;
      }
    }
    pos += obuSize;
  }
  return null;
}

export function parseAv1Dimensions(description) {
  const bytes = hexToBytes(description);
  if (!bytes || bytes.length < 6 || bytes[0] !== 0x81) return null;
  const info = parseAv1SequenceHeader(bytes.subarray(4));
  return info ? { width: info.width, height: info.height } : null;
}

// Strip OBU_TEMPORAL_DELIMITER (type 2) and OBU_PADDING (type 15) per AV1-ISOBMFF §2.4.
export function sanitizeAv1Sample(payload) {
  let pos = 0;
  let needsStrip = false;
  const spans = [];

  while (pos < payload.length) {
    const start = pos;
    const hdr = payload[pos++];
    if (hdr & 0x80) return payload;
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

// Build spec-exact av1C from Sequence Header OBU (preferred) with validated codec-string fallback.
export function buildFallbackAv1C(codec, firstFrame) {
  const seq = firstFrame ? parseAv1SequenceHeader(firstFrame) : null;
  const parts = String(codec || "").split(".");

  const parsedProfile = Number.parseInt(parts[1] ?? "", 10);
  const levelTier = parts[2] ?? "08M";
  const parsedLevel = Number.parseInt(levelTier.slice(0, 2), 10);
  const parsedTier = levelTier.endsWith("H") ? 1 : 0;
  const parsedDepth = Number.parseInt(parts[3] ?? "", 10);
  const parsedMono = parts.length >= 5 ? Number.parseInt(parts[4], 10) : NaN;
  const subStr = parts.length >= 6 && parts[5].length === 3 ? parts[5] : null;

  const profile = seq ? seq.seqProfile : (Number.isNaN(parsedProfile) ? 0 : parsedProfile);
  const level = seq ? seq.seqLevelIdx0 : (Number.isNaN(parsedLevel) ? 8 : parsedLevel);
  const tier = seq ? seq.seqTier0 : parsedTier;
  const bitDepth = Number.isNaN(parsedDepth) ? 8 : parsedDepth;
  const highBitdepth = seq ? seq.highBitdepth : (bitDepth >= 10 ? 1 : 0);
  const twelveBit = seq ? seq.twelveBit : (bitDepth >= 12 ? 1 : 0);
  const monochrome = seq ? seq.monochrome : (Number.isNaN(parsedMono) ? 0 : (parsedMono ? 1 : 0));
  const subX = seq ? seq.subsamplingX : (subStr ? Number(subStr[0]) & 1 : 1);
  const subY = seq ? seq.subsamplingY : (subStr ? Number(subStr[1]) & 1 : 1);
  const chromaPos = seq ? seq.chromaSamplePosition : (subStr ? Number(subStr[2]) & 3 : 0);

  const header = new Uint8Array([
    0x81, // marker(1)=1, version(7)=1
    ((profile & 0x07) << 5) | (level & 0x1f),
    ((tier & 0x01) << 7) |
      ((highBitdepth & 1) << 6) |
      ((twelveBit & 1) << 5) |
      ((monochrome & 1) << 4) |
      ((subX & 1) << 3) |
      ((subY & 1) << 2) |
      (chromaPos & 3),
    0x00,
  ]);
  return seq ? concatBytes([header, seq.rawObu]) : header;
}

// ---------- H.264 & HEVC SPS Parsers (Dimensions + 10-bit HEVC hvcC Fields) ----------

export function parseHevcSps(spsNalu) {
  if (!spsNalu || spsNalu.byteLength < 15) return null;
  const rbsp = removeEmulationPreventionBytes(spsNalu, 2);
  if (rbsp.byteLength < 13) return null;
  const br = new BitReader(rbsp);
  try {
    br.skipBits(4); // sps_video_parameter_set_id
    const maxSubLayersMinus1 = br.readBits(3);
    const temporalNesting = br.readBits(1);

    // general_profile_tier_level (12 bytes starting at rbsp[1])
    const ptl = rbsp.subarray(1, 13);
    br.skipBits(96);

    const subLayerProfilePresent = [];
    const subLayerLevelPresent = [];
    for (let i = 0; i < maxSubLayersMinus1; i++) {
      subLayerProfilePresent.push(br.readBits(1));
      subLayerLevelPresent.push(br.readBits(1));
    }
    if (maxSubLayersMinus1 > 0) {
      for (let i = maxSubLayersMinus1; i < 8; i++) br.skipBits(2);
    }
    for (let i = 0; i < maxSubLayersMinus1; i++) {
      if (subLayerProfilePresent[i]) br.skipBits(88);
      if (subLayerLevelPresent[i]) br.skipBits(8);
    }

    br.readUe(); // sps_seq_parameter_set_id
    const chromaFormatIdc = br.readUe();
    let separateColourPlane = 0;
    if (chromaFormatIdc === 3) {
      separateColourPlane = br.readBits(1);
    }
    const picWidth = br.readUe();
    const picHeight = br.readUe();
    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (br.readBits(1)) {
      cropLeft = br.readUe();
      cropRight = br.readUe();
      cropTop = br.readUe();
      cropBottom = br.readUe();
    }
    const bitDepthLumaMinus8 = br.readUe();
    const bitDepthChromaMinus8 = br.readUe();

    const effChroma = separateColourPlane ? 0 : chromaFormatIdc;
    const subWidthC = (effChroma === 1 || effChroma === 2) ? 2 : 1;
    const subHeightC = effChroma === 1 ? 2 : 1;
    const width = picWidth - subWidthC * (cropLeft + cropRight);
    const height = picHeight - subHeightC * (cropTop + cropBottom);
    if (width <= 0 || height <= 0) return null;

    return {
      ptl,
      maxSubLayersMinus1,
      temporalNesting,
      chromaFormatIdc: effChroma,
      bitDepthLumaMinus8,
      bitDepthChromaMinus8,
      width,
      height,
    };
  } catch {
    return null;
  }
}

export function parseHevcDimensionsFromHvcC(hvcC) {
  const bytes = hexToBytes(hvcC);
  if (!bytes || bytes.byteLength < 23) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numArrays = bytes[22];
  let pos = 23;
  for (let a = 0; a < numArrays && pos + 3 <= bytes.byteLength; a++) {
    const naluType = bytes[pos] & 0x3f;
    const numNalus = view.getUint16(pos + 1, false);
    pos += 3;
    for (let i = 0; i < numNalus && pos + 2 <= bytes.byteLength; i++) {
      const len = view.getUint16(pos, false);
      pos += 2;
      if (pos + len > bytes.byteLength) return null;
      if (naluType === 33) {
        const parsed = parseHevcSps(bytes.subarray(pos, pos + len));
        if (parsed) return { width: parsed.width, height: parsed.height };
      }
      pos += len;
    }
  }
  return null;
}

export function parseAvcSps(spsNalu) {
  if (!spsNalu || spsNalu.byteLength < 5) return null;
  const rbsp = removeEmulationPreventionBytes(spsNalu, 1);
  const br = new BitReader(rbsp);
  try {
    const profileIdc = br.readBits(8);
    br.skipBits(16); // constraint flags + level_idc
    br.readUe(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    let separateColourPlane = 0;
    const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
    if (highProfiles.has(profileIdc)) {
      chromaFormatIdc = br.readUe();
      if (chromaFormatIdc === 3) {
        separateColourPlane = br.readBits(1);
      }
      br.readUe(); // bit_depth_luma_minus8
      br.readUe(); // bit_depth_chroma_minus8
      br.skipBits(1); // qpprime_y_zero_transform_bypass_flag
      if (br.readBits(1)) {
        // seq_scaling_matrix_present_flag
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (br.readBits(1)) {
            const size = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < size; j++) {
              if (nextScale !== 0) {
                const delta = br.readSe();
                nextScale = (lastScale + delta + 256) % 256;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }

    br.readUe(); // log2_max_frame_num_minus4
    const picOrderCntType = br.readUe();
    if (picOrderCntType === 0) {
      br.readUe(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.skipBits(1); // delta_pic_order_always_zero_flag
      br.readSe(); // offset_for_non_ref_pic
      br.readSe(); // offset_for_top_to_bottom_field
      const numRefFrames = br.readUe();
      for (let i = 0; i < numRefFrames; i++) br.readSe();
    }

    br.readUe(); // max_num_ref_frames
    br.skipBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = br.readUe();
    const picHeightInMapUnitsMinus1 = br.readUe();
    const frameMbsOnlyFlag = br.readBits(1);
    if (!frameMbsOnlyFlag) br.skipBits(1); // mb_adaptive_frame_field_flag
    br.skipBits(1); // direct_8x8_inference_flag

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    if (br.readBits(1)) {
      cropLeft = br.readUe();
      cropRight = br.readUe();
      cropTop = br.readUe();
      cropBottom = br.readUe();
    }

    const chromaArrayType = separateColourPlane ? 0 : chromaFormatIdc;
    const cropUnitX = chromaArrayType === 0 ? 1 : (chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1);
    const cropUnitY = (chromaArrayType === 0 ? 1 : (chromaFormatIdc === 1 ? 2 : 1)) * (2 - frameMbsOnlyFlag);

    const width = (picWidthInMbsMinus1 + 1) * 16 - cropUnitX * (cropLeft + cropRight);
    const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - cropUnitY * (cropTop + cropBottom);
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  } catch {
    return null;
  }
}

export function parseAvcDimensionsFromAvcC(avcC) {
  const bytes = hexToBytes(avcC);
  if (!bytes || bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numSps = bytes[5] & 0x1f;
  let pos = 6;
  for (let i = 0; i < numSps && pos + 2 <= bytes.byteLength; i++) {
    const len = view.getUint16(pos, false);
    pos += 2;
    if (pos + len > bytes.byteLength) return null;
    const parsed = parseAvcSps(bytes.subarray(pos, pos + len));
    if (parsed) return parsed;
    pos += len;
  }
  return null;
}

// ---------- NALU Framing & Parameter-Set Policy (M3) ----------

function readLengthPrefixedNalus(data, lengthSize = 4) {
  if (data.length < lengthSize + 1) return null;
  const nalus = [];
  let pos = 0;
  while (pos < data.length) {
    if (pos + lengthSize > data.length) return null;
    let len = 0;
    for (let i = 0; i < lengthSize; i++) {
      len = len * 256 + data[pos + i];
    }
    pos += lengthSize;
    if (len === 0 || pos + len > data.length) return null;
    nalus.push(data.subarray(pos, pos + len));
    pos += len;
  }
  return nalus.length > 0 && pos === data.length ? nalus : null;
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

// Normalize both Annex-B and length-prefixed H.264/HEVC samples into 4-byte length-prefixed NALUs.
// Parameter-set stripping follows the sample entry type (avc1/hvc1 = strip out-of-band PS; avc3/hev1 = keep).
// L4: prefer Annex-B when no out-of-band avcC/hvcC description exists (avoids 00 00 01 XX colliding with LP length).
export function normalizeNaluSample(data, family, sampleEntryType, inputLengthSize = 4, preferAnnexB = false) {
  const stripParamSets = sampleEntryType === "avc1" || sampleEntryType === "hvc1";
  let nalus = null;
  let wasFourByteLp = false;

  if (preferAnnexB && startsWithAnnexB(data)) {
    nalus = splitAnnexBNalus(data);
    wasFourByteLp = false;
  } else {
    nalus = readLengthPrefixedNalus(data, inputLengthSize);
    wasFourByteLp = Boolean(nalus && inputLengthSize === 4);
    if (!nalus) {
      if (!startsWithAnnexB(data)) return data;
      nalus = splitAnnexBNalus(data);
      wasFourByteLp = false;
    }
  }
  if (!nalus || nalus.length === 0) return data;

  let changed = !wasFourByteLp;
  const filtered = [];
  for (let i = 0; i < nalus.length; i++) {
    const n = nalus[i];
    if (n.byteLength === 0) {
      changed = true;
      continue;
    }
    if (family === "h264") {
      const naluType = n[0] & 0x1f;
      if (naluType === 9 || (stripParamSets && (naluType === 7 || naluType === 8))) {
        changed = true;
        continue;
      }
    } else if (family === "hevc") {
      const naluType = (n[0] >> 1) & 0x3f;
      if (naluType === 35 || (stripParamSets && (naluType === 32 || naluType === 33 || naluType === 34))) {
        changed = true;
        continue;
      }
    }
    filtered.push(n);
  }
  if (!changed) return data;
  return filtered.length > 0 ? lengthPrefixNalus(filtered) : lengthPrefixNalus(nalus);
}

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

// Synthesize spec-exact hvcC from Annex-B VPS/SPS/PPS including 10-bit Main 10 bit depths (M2).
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

  const parsedSps = parseHevcSps(sps[0]);
  const ptl = parsedSps?.ptl ?? new Uint8Array(12);
  const maxSubLayersMinus1 = parsedSps?.maxSubLayersMinus1 ?? 0;
  const temporalNesting = parsedSps?.temporalNesting ?? 1;
  const chromaFormatIdc = parsedSps?.chromaFormatIdc ?? 1;
  const bitDepthLumaMinus8 = parsedSps?.bitDepthLumaMinus8 ?? 0;
  const bitDepthChromaMinus8 = parsedSps?.bitDepthChromaMinus8 ?? 0;

  const arrays = [];
  if (vps.length > 0) arrays.push([32, vps]);
  arrays.push([33, sps], [34, pps]);

  const header = new Uint8Array(23);
  header[0] = 1; // configurationVersion
  header.set(ptl, 1); // bytes 1..12
  header[13] = 0xf0; // min_spatial_segmentation_idc
  header[14] = 0x00;
  header[15] = 0xfc; // parallelismType
  header[16] = 0xfc | (chromaFormatIdc & 0x03);
  header[17] = 0xf8 | (bitDepthLumaMinus8 & 0x07);
  header[18] = 0xf8 | (bitDepthChromaMinus8 & 0x07);
  header[19] = 0x00; // avgFrameRate
  header[20] = 0x00;
  header[21] = ((maxSubLayersMinus1 + 1) << 3) | (temporalNesting << 2) | 3; // lengthSizeMinusOne = 3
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

// ---------- AAC & Opus Helpers (M10 multi-frame ADTS, L1 expandable esds) ----------

// Extract one or more raw AAC access units from either raw AAC or single/multi-frame ADTS payloads.
export function extractAacAccessUnits(data) {
  if (!data || data.byteLength === 0) return [];
  if (data.length < 7 || data[0] !== 0xff || (data[1] & 0xf6) !== 0xf0) {
    return [data];
  }
  const units = [];
  let pos = 0;
  while (pos < data.length) {
    if (pos + 7 > data.length || data[pos] !== 0xff || (data[pos + 1] & 0xf6) !== 0xf0) {
      // Not valid concatenated ADTS — if nothing parsed yet, treat original payload as raw AAC
      if (units.length === 0) return [data];
      throw new Error("Truncated or malformed concatenated ADTS payload");
    }
    const protectionAbsent = data[pos + 1] & 0x01;
    const headerLen = protectionAbsent ? 7 : 9;
    const frameLength =
      ((data[pos + 3] & 0x03) << 11) |
      (data[pos + 4] << 3) |
      ((data[pos + 5] & 0xe0) >>> 5);
    const numRawBlocksMinus1 = data[pos + 6] & 0x03;
    if (numRawBlocksMinus1 !== 0) {
      throw new Error(`Unsupported ADTS frame with ${numRawBlocksMinus1 + 1} raw data blocks`);
    }
    if (frameLength <= headerLen || pos + frameLength > data.length) {
      if (units.length === 0) return [data];
      throw new Error(`Invalid ADTS frame length ${frameLength}`);
    }
    units.push(data.subarray(pos + headerLen, pos + frameLength));
    pos += frameLength;
  }
  return units;
}

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

export function parseAdtsHeader(data) {
  if (!data || data.length < 7 || data[0] !== 0xff || (data[1] & 0xf6) !== 0xf0) return null;
  const profile = ((data[2] >>> 6) & 0x03) + 1; // 1=Main, 2=LC, 3=SSR
  const freqIdx = (data[2] >>> 2) & 0x0f;
  const channels = ((data[2] & 0x01) << 2) | ((data[3] >>> 6) & 0x03);
  const sampleRate = freqIdx < AAC_SAMPLE_RATES.length ? AAC_SAMPLE_RATES[freqIdx] : 0;
  return { profile, freqIdx, sampleRate, channels };
}

export function normalizeAacCodec(codec) {
  const c = String(codec || "mp4a.40.2").trim().toLowerCase();
  if (c === "mp4a.40.02" || c === "mp4a.67") return "mp4a.40.2";
  if (c === "mp4a.40.05") return "mp4a.40.5";
  return c;
}

export function buildFallbackAacAsc(sampleRate, channels, codec = "mp4a.40.2", firstFrame = null) {
  const c = normalizeAacCodec(codec);
  const adts = firstFrame ? parseAdtsHeader(firstFrame) : null;
  const ch = Math.max(1, Math.min((adts?.channels || channels || 2), 6));

  // Explicit HE-AAC (SBR: mp4a.40.5 / mp4a.40.05) or HE-AACv2 (PS: mp4a.40.29) without catalog ASC (H3 + L5)
  if (c === "mp4a.40.5" || c === "mp4a.40.29") {
    const extRate = sampleRate || (adts?.sampleRate ? adts.sampleRate * 2 : 48000);
    const coreRate = adts?.sampleRate && adts.sampleRate <= extRate
      ? adts.sampleRate
      : (extRate >= 32000 ? Math.round(extRate / 2) : extRate);
    const coreIdx = AAC_SAMPLE_RATES.indexOf(coreRate);
    const extIdx = AAC_SAMPLE_RATES.indexOf(extRate);
    if (coreIdx < 0 || extIdx < 0) {
      throw new Error(`Cannot synthesize HE-AAC AudioSpecificConfig for ${coreRate}->${extRate} Hz`);
    }
    const coreCh = c === "mp4a.40.29" ? 1 : ch;
    const aot = c === "mp4a.40.29" ? 29 : 5;
    // Explicit SBR/PS AudioSpecificConfig: AOT(5) | coreFreqIdx(4) | coreCh(4) | extFreqIdx(4) | coreAOT=2(5) | pad(2)
    const b0 = ((aot & 0x1f) << 3) | ((coreIdx >>> 1) & 0x07);
    const b1 = ((coreIdx & 0x01) << 7) | ((coreCh & 0x0f) << 3) | ((extIdx >>> 1) & 0x07);
    const b2 = ((extIdx & 0x01) << 7) | ((2 & 0x1f) << 2);
    const b3 = 0x00;
    return new Uint8Array([b0, b1, b2, b3]);
  }

  if (c !== "mp4a.40.2") {
    throw new Error(`Missing AudioSpecificConfig for unsupported AAC codec profile: ${codec}`);
  }

  const effRate = adts?.sampleRate || sampleRate || 48000;
  const srIdx = AAC_SAMPLE_RATES.indexOf(effRate);
  if (srIdx < 0) {
    throw new Error(`Unsupported AAC-LC sample rate without AudioSpecificConfig: ${effRate}`);
  }
  const objectType = 2; // AAC-LC
  return new Uint8Array([
    ((objectType & 0x1f) << 3) | ((srIdx >>> 1) & 0x07),
    ((srIdx & 0x01) << 7) | ((ch & 0x0f) << 3),
  ]);
}

// Parse exact Opus packet duration in 48 kHz samples from TOC byte (RFC 6716 §3.1).
const OPUS_CONFIG_SAMPLES = [
  480, 960, 1920, 2880,
  480, 960, 1920, 2880,
  480, 960, 1920, 2880,
  480, 960,
  480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
  120, 240, 480, 960,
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

export function buildOpusDops(description, channels = 2, inputSampleRate = 48000) {
  const bytes = hexToBytes(description);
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
    out[0] = 0;
    out[1] = outChannels;
    ov.setUint16(2, preSkip, false);
    ov.setUint32(4, inRate, false);
    ov.setInt16(8, gain, false);
    out[10] = mappingFamily;
    if (extra.byteLength > 0) out.set(extra, 11);
    return out;
  }
  if (bytes && bytes.length >= 11 && bytes[0] === 0 && bytes[1] >= 1 && bytes[1] <= 8) {
    return bytes;
  }
  const out = new Uint8Array(11);
  const ov = new DataView(out.buffer);
  out[0] = 0;
  out[1] = Math.max(1, Math.min(channels || 2, 2));
  ov.setUint16(2, 312, false);
  ov.setUint32(4, inputSampleRate || 48000, false);
  ov.setInt16(8, 0, false);
  out[10] = 0;
  return out;
}

// ISO/IEC 14496-1 expandable 7-bit descriptor length encoding (L1).
function encodeMp4Descriptor(tag, payload) {
  const len = payload.byteLength;
  const sizeBytes = [];
  let rem = len;
  do {
    sizeBytes.unshift(rem & 0x7f);
    rem >>>= 7;
  } while (rem > 0);
  for (let i = 0; i < sizeBytes.length - 1; i++) {
    sizeBytes[i] |= 0x80;
  }
  const out = new Uint8Array(1 + sizeBytes.length + len);
  out[0] = tag & 0xff;
  out.set(sizeBytes, 1);
  out.set(payload, 1 + sizeBytes.length);
  return out;
}

function buildEsdsBox(ascBytes, bitrate = 256000) {
  const decSpecificInfo = encodeMp4Descriptor(0x05, ascBytes);
  const decConfigHeader = new Uint8Array(13);
  const dv = new DataView(decConfigHeader.buffer);
  decConfigHeader[0] = 0x40; // MPEG-4 Audio
  decConfigHeader[1] = 0x15; // streamType=5 (audio), upstream=0, reserved=1
  const br = Math.max(0, Math.round(bitrate || 256000));
  dv.setUint32(5, br, false);
  dv.setUint32(9, br, false);
  const decConfigDesc = encodeMp4Descriptor(0x04, concatBytes([decConfigHeader, decSpecificInfo]));
  const slConfigDesc = encodeMp4Descriptor(0x06, new Uint8Array([0x02]));
  const esDesc = encodeMp4Descriptor(0x03, concatBytes([new Uint8Array([0x00, 0x01, 0x00]), decConfigDesc, slConfigDesc]));
  return fullBox("esds", 0, 0, esDesc);
}

// ---------- CMAF Init & Media Segment Parser (C2 true DTS, C3, M1, M6) ----------

function iterBoxes(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = [];
  let offset = 0;
  while (offset < data.byteLength) {
    const rem = data.byteLength - offset;
    if (rem < 8) throw new Error(`Truncated MP4 box header (${rem} bytes left)`);
    let size = view.getUint32(offset, false);
    const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
    let header = 8;
    if (size === 1) {
      if (rem < 16) throw new Error(`Truncated extended ${type} box`);
      const large = view.getBigUint64(offset + 8, false);
      if (large > BigInt(rem)) throw new Error(`Oversized ${type} box`);
      size = Number(large);
      header = 16;
    } else if (size === 0) {
      size = rem;
    }
    if (type === "uuid") header += 16;
    if (size < header || size > rem) throw new Error(`Invalid ${type} box size ${size}`);
    out.push({
      type,
      offset,
      raw: data.subarray(offset, offset + size),
      payload: data.subarray(offset + header, offset + size),
    });
    offset += size;
  }
  return out;
}

function findMp4Descriptor(data, targetTag) {
  let pos = 0;
  while (pos < data.length) {
    const tag = data[pos++];
    let size = 0;
    for (let i = 0; i < 4; i++) {
      if (pos >= data.length) throw new Error("Truncated MP4 descriptor size");
      const b = data[pos++];
      size = (size << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    if (pos + size > data.length) throw new Error("Truncated MP4 descriptor body");
    if (tag === targetTag) return data.subarray(pos, pos + size);
    pos += size;
  }
  return null;
}

function extractAscFromEsds(esdsPayload) {
  if (esdsPayload.byteLength < 6) return null;
  const es = findMp4Descriptor(esdsPayload.subarray(4), 0x03);
  if (!es || es.byteLength < 3) return null;
  const flags = es[2];
  let off = 3;
  if (flags & 0x80) off += 2;
  if (flags & 0x40) off += 1 + (es[off] ?? 0);
  if (flags & 0x20) off += 2;
  if (off >= es.byteLength) return null;
  const dcd = findMp4Descriptor(es.subarray(off), 0x04);
  if (!dcd || dcd.byteLength < 13) return null;
  const dsi = findMp4Descriptor(dcd.subarray(13), 0x05);
  return dsi ? new Uint8Array(dsi) : null;
}

export function parseCmafInit(initBytes) {
  const top = iterBoxes(initBytes);
  const moovBox = top.find((b) => b.type === "moov");
  if (!moovBox) throw new Error("CMAF init segment missing moov");
  const moov = iterBoxes(moovBox.payload);
  const trakBox = moov.find((b) => b.type === "trak");
  if (!trakBox) throw new Error("CMAF init segment missing trak");
  const trak = iterBoxes(trakBox.payload);

  let trackId = 1;
  const tkhdBox = trak.find((b) => b.type === "tkhd");
  if (tkhdBox) {
    const tv = new DataView(tkhdBox.payload.buffer, tkhdBox.payload.byteOffset, tkhdBox.payload.byteLength);
    const ver = tkhdBox.payload[0];
    trackId = tv.getUint32(ver === 1 ? 20 : 12, false);
  }

  const mdiaBox = trak.find((b) => b.type === "mdia");
  if (!mdiaBox) throw new Error("CMAF init segment missing mdia");
  const mdia = iterBoxes(mdiaBox.payload);

  const mdhdBox = mdia.find((b) => b.type === "mdhd");
  if (!mdhdBox) throw new Error("CMAF init segment missing mdhd");
  const mv = new DataView(mdhdBox.payload.buffer, mdhdBox.payload.byteOffset, mdhdBox.payload.byteLength);
  const timescale = mv.getUint32(mdhdBox.payload[0] === 1 ? 20 : 12, false);
  if (!timescale) throw new Error("CMAF mdhd timescale is zero");

  const hdlrBox = mdia.find((b) => b.type === "hdlr");
  if (!hdlrBox || hdlrBox.payload.byteLength < 12) throw new Error("CMAF init segment missing hdlr");
  const handler = String.fromCharCode(
    hdlrBox.payload[8], hdlrBox.payload[9], hdlrBox.payload[10], hdlrBox.payload[11]
  );
  const kind = handler === "soun" ? "audio" : handler === "vide" ? "video" : null;
  if (!kind) throw new Error(`Unsupported CMAF track handler: ${handler}`);

  const minf = iterBoxes(mdia.find((b) => b.type === "minf").payload);
  const stbl = iterBoxes(minf.find((b) => b.type === "stbl").payload);
  const stsdBox = stbl.find((b) => b.type === "stsd");
  const entries = iterBoxes(stsdBox.payload.subarray(8));
  if (entries.length === 0) throw new Error("CMAF stsd has no sample entries");
  const entry = entries[0];

  let width = 0;
  let height = 0;
  let description = null;
  let color = null;
  const extraBoxes = {};

  const fixedLen = kind === "video" ? 78 : 28;
  if (entry.payload.byteLength >= fixedLen) {
    const ev = new DataView(entry.payload.buffer, entry.payload.byteOffset, entry.payload.byteLength);
    if (kind === "video") {
      width = ev.getUint16(24, false);
      height = ev.getUint16(26, false);
    }
    const children = iterBoxes(entry.payload.subarray(fixedLen));
    for (const child of children) {
      if (child.type === "avcC" || child.type === "hvcC" || child.type === "av1C" || child.type === "dOps") {
        description = new Uint8Array(child.payload);
      } else if (child.type === "esds") {
        description = extractAscFromEsds(child.payload);
      } else if (child.type === "colr" || child.type === "mdcv" || child.type === "clli" || child.type === "pasp") {
        extraBoxes[child.type] = new Uint8Array(child.raw);
        if (child.type === "colr" && child.payload.byteLength >= 11) {
          const ct = String.fromCharCode(child.payload[0], child.payload[1], child.payload[2], child.payload[3]);
          if (ct === "nclx") {
            const cv = new DataView(child.payload.buffer, child.payload.byteOffset, child.payload.byteLength);
            color = {
              primaries: cv.getUint16(4, false),
              transfer: cv.getUint16(6, false),
              matrix: cv.getUint16(8, false),
              range: (child.payload[10] & 0x80) ? "full" : "limited",
            };
          }
        }
      }
    }
  }

  let defaultSampleDuration = 0;
  let defaultSampleSize = 0;
  let defaultSampleFlags = 0;
  const mvexBox = moov.find((b) => b.type === "mvex");
  if (mvexBox) {
    for (const b of iterBoxes(mvexBox.payload)) {
      if (b.type !== "trex" || b.payload.byteLength < 24) continue;
      const tv = new DataView(b.payload.buffer, b.payload.byteOffset, b.payload.byteLength);
      if (tv.getUint32(4, false) === trackId) {
        defaultSampleDuration = tv.getUint32(12, false);
        defaultSampleSize = tv.getUint32(16, false);
        defaultSampleFlags = tv.getUint32(20, false);
        break;
      }
    }
  }

  return {
    sampleEntryType: entry.type,
    width,
    height,
    timescale,
    trackId,
    kind,
    description,
    color,
    extraBoxes,
    defaultSampleDuration,
    defaultSampleSize,
    defaultSampleFlags,
  };
}

// Parse one or multiple moof+mdat fragments, preserving true DTS, PTS, duration, and sync flags (C2, M6).
export function decodeCmafSegment(segment, init, moqTimestamp) {
  const top = iterBoxes(segment);
  const allSamples = [];

  for (let idx = 0; idx < top.length; idx++) {
    if (top[idx].type !== "moof") continue;
    const moof = top[idx];
    let mdat = null;
    for (let j = idx + 1; j < top.length; j++) {
      if (top[j].type === "mdat") {
        mdat = top[j];
        idx = j;
        break;
      }
      if (top[j].type === "moof") break;
    }
    if (!mdat) throw new Error("CMAF moof missing matching mdat");

    const moofChildren = iterBoxes(moof.payload);
    const trafs = moofChildren.filter((b) => b.type === "traf");
    let chosenTraf = null;
    for (const t of trafs) {
      const children = iterBoxes(t.payload);
      const tfhd = children.find((b) => b.type === "tfhd");
      if (!tfhd) continue;
      const tv = new DataView(tfhd.payload.buffer, tfhd.payload.byteOffset, tfhd.payload.byteLength);
      if (tv.getUint32(4, false) === init.trackId) {
        chosenTraf = children;
        break;
      }
    }
    if (!chosenTraf && trafs.length > 0) {
      chosenTraf = iterBoxes(trafs[0].payload);
    }
    if (!chosenTraf) continue;

    let baseDecodeTime = 0;
    const tfdtBox = chosenTraf.find((b) => b.type === "tfdt");
    if (tfdtBox) {
      const v = new DataView(tfdtBox.payload.buffer, tfdtBox.payload.byteOffset, tfdtBox.payload.byteLength);
      baseDecodeTime = tfdtBox.payload[0] === 1
        ? Number(v.getBigUint64(4, false))
        : v.getUint32(4, false);
    }

    let defDur = init.defaultSampleDuration;
    let defSize = init.defaultSampleSize;
    let defFlags = init.defaultSampleFlags;
    const tfhdBox = chosenTraf.find((b) => b.type === "tfhd");
    if (tfhdBox) {
      const v = new DataView(tfhdBox.payload.buffer, tfhdBox.payload.byteOffset, tfhdBox.payload.byteLength);
      const flags = (tfhdBox.payload[1] << 16) | (tfhdBox.payload[2] << 8) | tfhdBox.payload[3];
      let p = 8;
      if (flags & 0x01) p += 8; // base_data_offset
      if (flags & 0x02) p += 4; // sample_description_index
      if (flags & 0x08) { defDur = v.getUint32(p, false); p += 4; }
      if (flags & 0x10) { defSize = v.getUint32(p, false); p += 4; }
      if (flags & 0x20) { defFlags = v.getUint32(p, false); p += 4; }
    }

    const truns = chosenTraf.filter((b) => b.type === "trun");
    const mdatData = mdat.payload;
    const mdatRelStart = (mdatData.byteOffset - segment.byteOffset) - moof.offset;
    let dataOff = 0;
    let decodeTime = baseDecodeTime;

    for (const trunBox of truns) {
      const v = new DataView(trunBox.payload.buffer, trunBox.payload.byteOffset, trunBox.payload.byteLength);
      const ver = trunBox.payload[0];
      const flags = (trunBox.payload[1] << 16) | (trunBox.payload[2] << 8) | trunBox.payload[3];
      const sampleCount = v.getUint32(4, false);
      let p = 8;
      if (flags & 0x01) {
        const trunOffset = v.getInt32(p, false);
        p += 4;
        if (trunOffset >= mdatRelStart) {
          dataOff = trunOffset - mdatRelStart;
        }
      }
      const firstFlags = (flags & 0x04) ? v.getUint32(p, false) : undefined;
      if (flags & 0x04) p += 4;

      for (let i = 0; i < sampleCount; i++) {
        const sDur = (flags & 0x100) ? v.getUint32(p, false) : defDur;
        if (flags & 0x100) p += 4;
        const sSize = (flags & 0x200) ? v.getUint32(p, false) : defSize;
        if (flags & 0x200) p += 4;
        const eFlags = (flags & 0x400) ? v.getUint32(p, false) : undefined;
        if (flags & 0x400) p += 4;
        const cto = (flags & 0x800) ? (ver === 1 ? v.getInt32(p, false) : v.getUint32(p, false)) : 0;
        if (flags & 0x800) p += 4;

        if (sSize <= 0 || dataOff + sSize > mdatData.byteLength) {
          throw new Error(`Invalid CMAF sample bounds (size=${sSize}, off=${dataOff}, mdat=${mdatData.byteLength})`);
        }
        const sFlags = i === 0 && firstFlags !== undefined ? firstFlags : (eFlags ?? defFlags);
        const keyframe = init.kind === "video" && ((sFlags & (0x00010000 | 0x01000000)) === 0);
        const data = new Uint8Array(mdatData.subarray(dataOff, dataOff + sSize));
        dataOff += sSize;

        allSamples.push({
          data,
          rawDts: decodeTime,
          rawPts: decodeTime + cto,
          durationUs: Math.round((sDur * 1_000_000) / init.timescale),
          keyframe,
        });
        decodeTime += sDur;
      }
    }
  }

  if (allSamples.length === 0) return [];

  // Map raw ticks onto the MoQ broadcast timeline (preserving exact PTS - DTS offsets!)
  let minRawPts = allSamples[0].rawPts;
  for (let i = 1; i < allSamples.length; i++) {
    if (allSamples[i].rawPts < minRawPts) minRawPts = allSamples[i].rawPts;
  }

  // C1 fix: @moq/net Time.Timestamp exposes asMicros() (not toDuration()).
  const scaledStartUs = moqTimestamp && moqTimestamp.scale != null && typeof moqTimestamp.asMicros === "function"
    ? Math.round(moqTimestamp.asMicros())
    : null;

  return allSamples.map((s) => {
    const ptsUs = scaledStartUs !== null
      ? scaledStartUs + Math.round(((s.rawPts - minRawPts) * 1_000_000) / init.timescale)
      : Math.round((s.rawPts * 1_000_000) / init.timescale);
    const dtsUs = scaledStartUs !== null
      ? scaledStartUs + Math.round(((s.rawDts - minRawPts) * 1_000_000) / init.timescale)
      : Math.round((s.rawDts * 1_000_000) / init.timescale);
    return {
      data: s.data,
      ptsUs,
      dtsUs,
      durationUs: s.durationUs,
      keyframe: s.keyframe,
    };
  });
}

// ---------- Init & Media Segment Builders ----------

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
  v.setUint32(8, 1000, false);
  v.setUint32(16, 0x00010000, false);
  v.setUint16(20, 0x0100, false);
  v.setUint32(32, 0x00010000, false);
  v.setUint32(48, 0x00010000, false);
  v.setUint32(64, 0x40000000, false);
  v.setUint32(92, 2, false);
  return fullBox("mvhd", 0, 0, b);
}

function buildTkhdBox(trackId, width, height, isAudio) {
  const b = new Uint8Array(80);
  const v = new DataView(b.buffer);
  v.setUint32(8, trackId, false);
  if (isAudio) v.setUint16(32, 0x0100, false);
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
  v.setUint16(16, 0x55c4, false);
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

function hasOutOfBandParamSets(family, descBytes) {
  if (!descBytes) return false;
  if (family === "h264") {
    return descBytes.byteLength >= 7 && (descBytes[5] & 0x1f) > 0;
  }
  if (family === "hevc") {
    return descBytes.byteLength >= 23 && descBytes[22] > 0;
  }
  return true;
}

export function getVideoSampleEntryType(codec, cmafInit = null) {
  const family = classifyVideoCodec(codec);
  if (family === "av1") return "av01";
  if (family === "hevc") {
    if (cmafInit?.sampleEntryType === "hev1" && !hasOutOfBandParamSets("hevc", cmafInit.description)) {
      return "hev1";
    }
    return String(codec).startsWith("hev1") || cmafInit?.sampleEntryType === "hev1" ? "hev1" : "hvc1";
  }
  if (family === "h264") {
    if (cmafInit?.sampleEntryType === "avc3" && !hasOutOfBandParamSets("h264", cmafInit.description)) {
      return "avc3";
    }
    return String(codec).startsWith("avc3") || cmafInit?.sampleEntryType === "avc3" ? "avc3" : "avc1";
  }
  return null;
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
  cmafInit,
}) {
  const family = classifyVideoCodec(codec);
  let descBytes = hexToBytes(description) || cmafInit?.description || null;
  let width = codedWidth || cmafInit?.width || 0;
  let height = codedHeight || cmafInit?.height || 0;
  // M7: preserve CMAF in-band sample-entry type (avc3/hev1) so required in-band SPS/PPS are not stripped!
  const sampleEntryType = getVideoSampleEntryType(codec, cmafInit);
  let derivedColor = mergeColorMetadata(color, cmafInit?.color);
  let configBox;
  let naluLengthSize = 4;
  const brands = ["isom", "iso6", "cmfc", "mp41"];

  if (family === "av1") {
    const seqFromDesc = descBytes && descBytes.length > 4 && descBytes[0] === 0x81
      ? parseAv1SequenceHeader(descBytes.subarray(4))
      : null;
    const seqFromKf = firstKeyframe ? parseAv1SequenceHeader(firstKeyframe) : null;
    const seq = seqFromDesc || seqFromKf;

    if (!descBytes || descBytes.length < 4) {
      descBytes = buildFallbackAv1C(codec, firstKeyframe);
    }
    if ((!width || !height) && seq) {
      width = seq.width;
      height = seq.height;
    }
    // M6: merge field-by-field across catalog -> CMAF -> extended codec string -> AV1 Sequence Header
    derivedColor = mergeColorMetadata(color, cmafInit?.color, parseAv1CodecStringColor(codec), seq?.color);
    configBox = box("av1C", descBytes);
    brands.push("av01");
  } else if (family === "hevc") {
    if ((!descBytes || (!hasOutOfBandParamSets("hevc", descBytes) && sampleEntryType === "hvc1")) && firstKeyframe) {
      const built = buildHvcCFromAnnexB(firstKeyframe);
      if (built) descBytes = built;
    }
    if (!descBytes) {
      throw new Error("Missing HEVC configuration (hvcC)");
    }
    if (descBytes.byteLength >= 22) {
      naluLengthSize = (descBytes[21] & 0x03) + 1;
    }
    if (!width || !height) {
      const dims = parseHevcDimensionsFromHvcC(descBytes);
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    }
    const outDesc = new Uint8Array(descBytes);
    if (outDesc.byteLength >= 22) outDesc[21] = (outDesc[21] & 0xfc) | 0x03;
    configBox = box("hvcC", outDesc);
    brands.push(sampleEntryType);
  } else if (family === "h264") {
    if ((!descBytes || (!hasOutOfBandParamSets("h264", descBytes) && sampleEntryType === "avc1")) && firstKeyframe) {
      const built = buildAvcCFromAnnexB(firstKeyframe);
      if (built) descBytes = built;
    }
    if (!descBytes) {
      throw new Error("Missing H.264 configuration (avcC)");
    }
    if (descBytes.byteLength >= 5) {
      naluLengthSize = (descBytes[4] & 0x03) + 1;
    }
    if (!width || !height) {
      const dims = parseAvcDimensionsFromAvcC(descBytes);
      if (dims) {
        width = dims.width;
        height = dims.height;
      }
    }
    const outDesc = new Uint8Array(descBytes);
    if (outDesc.byteLength >= 5) outDesc[4] = (outDesc[4] & 0xfc) | 0x03;
    configBox = box("avcC", outDesc);
    brands.push(sampleEntryType);
  } else {
    throw new Error(`Unsupported video codec for native MSE player: ${codec}`);
  }

  if (!width || !height) {
    throw new Error(`Unable to determine video dimensions for ${codec}`);
  }

  const vse = new Uint8Array(78);
  const v = new DataView(vse.buffer);
  v.setUint16(6, 1, false);
  v.setUint16(24, width, false);
  v.setUint16(26, height, false);
  v.setUint32(28, 0x00480000, false);
  v.setUint32(32, 0x00480000, false);
  v.setUint16(40, 1, false);
  v.setUint16(74, 0x0018, false);
  v.setInt16(76, -1, false);

  const childBoxes = [configBox];
  if (displayAspectWidth && displayAspectHeight) {
    const num = displayAspectWidth * height;
    const den = displayAspectHeight * width;
    if (num !== den && num > 0 && den > 0) {
      const g = gcd(num, den);
      childBoxes.push(box("pasp", u32(num / g), u32(den / g)));
    }
  } else if (cmafInit?.extraBoxes?.pasp) {
    childBoxes.push(cmafInit.extraBoxes.pasp);
  }

  const colr = buildColrBox(derivedColor) || cmafInit?.extraBoxes?.colr || null;
  if (colr) childBoxes.push(colr);
  const mdcv = buildMdcvBox(derivedColor?.mastering) || cmafInit?.extraBoxes?.mdcv || null;
  if (mdcv) childBoxes.push(mdcv);
  const clli = buildClliBox(derivedColor?.contentLight) || cmafInit?.extraBoxes?.clli || null;
  if (clli) childBoxes.push(clli);

  const sampleEntry = box(sampleEntryType, vse, ...childBoxes);
  const vmhd = fullBox("vmhd", 0, 0x000001, new Uint8Array(8));
  const minf = box("minf", vmhd, buildDinfBox(), buildEmptyStbl(sampleEntry));
  const mdia = box("mdia", buildMdhdBox(timescale), buildHdlrBox("vide", "VideoHandler"), minf);
  const trak = box("trak", buildTkhdBox(trackId, width, height, false), mdia);
  const moov = box("moov", buildMvhdBox(), trak, buildMvexBox(trackId));
  const ftyp = box("ftyp", ascii4("isom"), u32(0x200), ...brands.map(ascii4));

  const outCodec =
    sampleEntryType === "avc3" && codec.startsWith("avc1")
      ? `avc3${codec.slice(4)}`
      : sampleEntryType === "hev1" && codec.startsWith("hvc1")
        ? `hev1${codec.slice(4)}`
        : codec;

  return {
    initSegment: concatBytes([ftyp, moov]),
    width,
    height,
    family,
    sampleEntryType,
    naluLengthSize,
    color: derivedColor,
    mimeType: `video/mp4; codecs="${outCodec}"`,
  };
}

export function buildAudioInitSegment({
  trackId = 1,
  codec,
  description,
  sampleRate = 48000,
  numberOfChannels = 2,
  bitrate = 128000,
  cmafInit,
  firstFrame,
}) {
  const family = classifyAudioCodec(codec);
  const rawDesc = hexToBytes(description) || cmafInit?.description || null;
  let timescale;
  let sampleEntryType;
  let configBox;
  let mimeCodec;
  let entryChannels = numberOfChannels || 2;
  let entryRate = sampleRate || 48000;
  let ascBytes = null;

  if (family === "aac") {
    ascBytes = rawDesc || buildFallbackAacAsc(entryRate, entryChannels, codec, firstFrame);
    timescale = entryRate;
    sampleEntryType = "mp4a";
    configBox = buildEsdsBox(ascBytes, bitrate);
    mimeCodec = normalizeAacCodec(codec);
  } else if (family === "opus") {
    const dops = buildOpusDops(rawDesc, entryChannels, entryRate);
    entryChannels = dops[1];
    entryRate = 48000;
    timescale = 48000;
    sampleEntryType = "Opus";
    configBox = box("dOps", dops);
    mimeCodec = "opus";
  } else {
    throw new Error(`Unsupported audio codec for native MSE player: ${codec}`);
  }

  const ase = new Uint8Array(28);
  const v = new DataView(ase.buffer);
  v.setUint16(6, 1, false);
  v.setUint16(16, entryChannels, false);
  v.setUint16(18, 16, false);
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
  const tfhd = fullBox("tfhd", 0, 0x020000, u32(trackId));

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
  let p = 8;
  for (let i = 0; i < sampleCount; i++) {
    const s = samples[i];
    trunView.setUint32(p, Math.max(1, Math.round(s.duration)) >>> 0, false); p += 4;
    trunView.setUint32(p, s.data.byteLength >>> 0, false); p += 4;
    trunView.setUint32(p, (s.flags ?? SAMPLE_FLAGS_SYNC) >>> 0, false); p += 4;
    if (hasCto) {
      const cto = Math.round(s.cto || 0);
      if (cto < -2147483648 || cto > 2147483647) {
        throw new RangeError(`Composition time offset overflow: ${cto}`);
      }
      trunView.setInt32(p, cto, false); p += 4;
    }
  }
  const trun = fullBox("trun", trunVersion, trunFlags, trunBody);
  const traf = box("traf", tfhd, tfdt, trun);
  const moof = box("moof", mfhd, traf);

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
