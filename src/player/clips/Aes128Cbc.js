/**
 * 零依赖 AES-128-CBC 解密引擎与 data: URI / PNG 外包剥离工具 (Aes128Cbc)
 *
 * 设计目标：
 * 1. 解决非安全上下文 (局域网 HTTP 网关) 或跨 Realm 隔离沙箱 (Safari Stay / Xray) 下 crypto.subtle 不可用或抛 TypeError
 * 2. 支持标准 FIPS-197 AES-128-CBC + PKCS#7 去填充，以及非标准零填充/无填充密文回退验证
 * 3. 支持剥离外包在 AES-128 密文之外的 PNG 伪装壳 (89 50 4E 47 ... IEND + 16N 密文)
 * 4. 支持内联 data: URI #EXT-X-KEY 密钥字节解码
 */

let _tables = null;

function gmul(a, b) {
    let p = 0;
    let x = a & 0xff;
    let y = b & 0xff;
    for (let i = 0; i < 8; i++) {
        if (y & 1) p ^= x;
        const hi = x & 0x80;
        x = (x << 1) & 0xff;
        if (hi) x ^= 0x1b;
        y >>>= 1;
    }
    return p;
}

function gfInv(a) {
    if (a === 0) return 0;
    let res = 1;
    let base = a & 0xff;
    let exp = 254;
    while (exp > 0) {
        if (exp & 1) res = gmul(res, base);
        base = gmul(base, base);
        exp >>>= 1;
    }
    return res;
}

function rotl8(x, shift) {
    return ((x << shift) | (x >>> (8 - shift))) & 0xff;
}

function ensureAesTables() {
    if (_tables) return _tables;
    const sbox = new Uint8Array(256);
    const invSbox = new Uint8Array(256);
    const mul9 = new Uint8Array(256);
    const mul11 = new Uint8Array(256);
    const mul13 = new Uint8Array(256);
    const mul14 = new Uint8Array(256);

    for (let i = 0; i < 256; i++) {
        const inv = gfInv(i);
        const s = (inv ^ rotl8(inv, 1) ^ rotl8(inv, 2) ^ rotl8(inv, 3) ^ rotl8(inv, 4) ^ 0x63) & 0xff;
        sbox[i] = s;
        invSbox[s] = i;
        mul9[i] = gmul(i, 9);
        mul11[i] = gmul(i, 11);
        mul13[i] = gmul(i, 13);
        mul14[i] = gmul(i, 14);
    }

    const rcon = new Uint8Array([0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]);
    _tables = { sbox, invSbox, mul9, mul11, mul13, mul14, rcon };
    return _tables;
}

function expandKey128(keyBytes) {
    const { sbox, rcon } = ensureAesTables();
    const rk = new Uint8Array(176); // 11 * 16
    rk.set(keyBytes.subarray(0, 16), 0);

    for (let i = 16; i < 176; i += 4) {
        let t0 = rk[i - 4];
        let t1 = rk[i - 3];
        let t2 = rk[i - 2];
        let t3 = rk[i - 1];

        if ((i & 15) === 0) {
            const tmp = t0;
            t0 = sbox[t1] ^ rcon[i >>> 4];
            t1 = sbox[t2];
            t2 = sbox[t3];
            t3 = sbox[tmp];
        }

        rk[i] = rk[i - 16] ^ t0;
        rk[i + 1] = rk[i - 15] ^ t1;
        rk[i + 2] = rk[i - 14] ^ t2;
        rk[i + 3] = rk[i - 13] ^ t3;
    }
    return rk;
}

function addRoundKey(state, rk, offset) {
    for (let i = 0; i < 16; i++) {
        state[i] ^= rk[offset + i];
    }
}

function invShiftRows(s) {
    // Row 1: shift right 1
    let t = s[13];
    s[13] = s[9];
    s[9] = s[5];
    s[5] = s[1];
    s[1] = t;

    // Row 2: shift right 2
    t = s[2];
    s[2] = s[10];
    s[10] = t;
    t = s[6];
    s[6] = s[14];
    s[14] = t;

    // Row 3: shift right 3 (left 1)
    t = s[3];
    s[3] = s[7];
    s[7] = s[11];
    s[11] = s[15];
    s[15] = t;
}

function invSubBytes(state, invSbox) {
    for (let i = 0; i < 16; i++) {
        state[i] = invSbox[state[i]];
    }
}

function invMixColumns(s, mul9, mul11, mul13, mul14) {
    for (let c = 0; c < 16; c += 4) {
        const s0 = s[c];
        const s1 = s[c + 1];
        const s2 = s[c + 2];
        const s3 = s[c + 3];
        s[c] = mul14[s0] ^ mul11[s1] ^ mul13[s2] ^ mul9[s3];
        s[c + 1] = mul9[s0] ^ mul14[s1] ^ mul11[s2] ^ mul13[s3];
        s[c + 2] = mul13[s0] ^ mul9[s1] ^ mul14[s2] ^ mul11[s3];
        s[c + 3] = mul11[s0] ^ mul13[s1] ^ mul9[s2] ^ mul14[s3];
    }
}

function stripPkcs7Padding(bytes) {
    if (bytes.length === 0) return null;
    const pad = bytes[bytes.length - 1];
    if (pad < 1 || pad > 16 || pad > bytes.length) return null;
    for (let i = bytes.length - pad; i < bytes.length; i++) {
        if (bytes[i] !== pad) return null;
    }
    return bytes.subarray(0, bytes.length - pad);
}

/**
 * 拷贝任意 TypedArray / ArrayBuffer 为当前 Realm 独立的 Uint8Array
 */
export function toFreshRealmBytes(input) {
    if (!input) return new Uint8Array(0);
    if (input instanceof Uint8Array) {
        const out = new Uint8Array(input.length);
        out.set(input);
        return out;
    }
    if (ArrayBuffer.isView(input)) {
        const src = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        const out = new Uint8Array(src.length);
        out.set(src);
        return out;
    }
    if (input instanceof ArrayBuffer) {
        return new Uint8Array(input.slice(0));
    }
    if (typeof input.byteLength === 'number' && input.byteLength > 0) {
        try {
            const view = new Uint8Array(input);
            const out = new Uint8Array(view.length);
            out.set(view);
            return out;
        } catch (_) {}
    }
    return new Uint8Array(0);
}

/**
 * 解码 data: URI（base64 或 percent-encoding）为原始字节
 * @param {string} uri
 * @returns {Uint8Array | null}
 */
export function decodeDataUriBytes(uri) {
    if (typeof uri !== 'string' || !/^data:/i.test(uri.trim())) return null;
    const commaIdx = uri.indexOf(',');
    if (commaIdx === -1) return null;
    const meta = uri.slice(5, commaIdx);
    const dataPart = uri.slice(commaIdx + 1);

    if (/;base64/i.test(meta)) {
        const b64 = dataPart.replace(/\s+/g, '');
        if (typeof atob === 'function') {
            try {
                const bin = atob(b64);
                const out = new Uint8Array(bin.length);
                for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
                return out;
            } catch (_) {
                return null;
            }
        }
        if (typeof Buffer !== 'undefined') {
            try {
                return new Uint8Array(Buffer.from(b64, 'base64'));
            } catch (_) {
                return null;
            }
        }
        return null;
    }

    const bytes = [];
    for (let i = 0; i < dataPart.length; i++) {
        const ch = dataPart[i];
        if (ch === '%' && i + 2 < dataPart.length) {
            const hex = dataPart.slice(i + 1, i + 3);
            if (/^[0-9a-f]{2}$/i.test(hex)) {
                bytes.push(parseInt(hex, 16));
                i += 2;
                continue;
            }
        }
        bytes.push(dataPart.charCodeAt(i) & 0xff);
    }
    return new Uint8Array(bytes);
}

/**
 * 若密文外层包裹了 PNG 图片壳，剥离至 IEND 尾块之后并验证剩余长度为 16 字节整数倍
 * @param {Uint8Array} bytes
 * @returns {Uint8Array | null}
 */
export function stripPngOuterWrapper(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 24) return null;
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
        return null;
    }
    // PNG IEND + CRC: 49 45 4E 44 AE 42 60 82
    for (let i = 8; i <= bytes.length - 8; i++) {
        if (
            bytes[i] === 0x49 && bytes[i + 1] === 0x45 && bytes[i + 2] === 0x4e && bytes[i + 3] === 0x44 &&
            bytes[i + 4] === 0xae && bytes[i + 5] === 0x42 && bytes[i + 6] === 0x60 && bytes[i + 7] === 0x82
        ) {
            const afterEnd = i + 8;
            const rem = bytes.length - afterEnd;
            if (rem >= 16 && (rem % 16) === 0) {
                return bytes.subarray(afterEnd);
            }
        }
    }
    return null;
}

/**
 * 标准 FIPS-197 纯 JS AES-128-CBC 解密
 * @param {Uint8Array} ciphertext
 * @param {Uint8Array} keyBytes
 * @param {Uint8Array} ivBytes
 * @param {{ allowUnpadded?: boolean }} [options]
 * @returns {Uint8Array}
 */
export function decryptAes128CbcPure(ciphertext, keyBytes, ivBytes, { allowUnpadded = false } = {}) {
    const ct = toFreshRealmBytes(ciphertext);
    const key = toFreshRealmBytes(keyBytes);
    const iv = toFreshRealmBytes(ivBytes);

    if (key.length !== 16) throw new Error('INVALID_AES_KEY');
    if (iv.length !== 16) throw new Error('INVALID_AES_IV');
    if (ct.length === 0 || (ct.length % 16) !== 0) {
        throw new Error('INVALID_AES_CIPHERTEXT_LENGTH');
    }

    const { invSbox, mul9, mul11, mul13, mul14 } = ensureAesTables();
    const rk = expandKey128(key);
    const out = new Uint8Array(ct.length);
    const state = new Uint8Array(16);
    let prev = iv;

    for (let off = 0; off < ct.length; off += 16) {
        const block = ct.subarray(off, off + 16);
        state.set(block);

        addRoundKey(state, rk, 160);
        for (let round = 9; round >= 1; round--) {
            invShiftRows(state);
            invSubBytes(state, invSbox);
            addRoundKey(state, rk, round * 16);
            invMixColumns(state, mul9, mul11, mul13, mul14);
        }
        invShiftRows(state);
        invSubBytes(state, invSbox);
        addRoundKey(state, rk, 0);

        for (let i = 0; i < 16; i++) {
            out[off + i] = state[i] ^ prev[i];
        }
        prev = block;
    }

    const unpadded = stripPkcs7Padding(out);
    if (unpadded !== null) {
        return new Uint8Array(unpadded);
    }
    if (allowUnpadded) {
        return out;
    }
    throw new Error('AES_BAD_PADDING');
}

/**
 * 综合 AES-128-CBC 分片解密入口：
 * 1. 强制当前 Realm 独立字节拷贝，避免跨世界 Buffer 异常
 * 2. 优先硬件 crypto.subtle，失败或不可用时无感回落纯 JS AES-128-CBC
 * 3. 若密文外包 PNG 伪装壳，剥离 IEND 后的密文再试
 * 4. 若仅为非标准填充/无填充，配合 validateMedia 验证媒体魔数放行
 *
 * @param {Uint8Array} ciphertext
 * @param {Uint8Array} keyBytes
 * @param {Uint8Array} ivBytes
 * @param {{ validateMedia?: (plain: Uint8Array) => boolean }} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function decryptAes128Segment(ciphertext, keyBytes, ivBytes, { validateMedia = null } = {}) {
    const ct = toFreshRealmBytes(ciphertext);
    const key = toFreshRealmBytes(keyBytes);
    const iv = toFreshRealmBytes(ivBytes);

    if (key.length !== 16) throw new Error('INVALID_AES_KEY');
    if (iv.length !== 16) throw new Error('INVALID_AES_IV');

    const isAcceptable = (plain) => {
        if (!(plain instanceof Uint8Array) || plain.length === 0) return false;
        return typeof validateMedia === 'function' ? Boolean(validateMedia(plain)) : true;
    };

    const trySubtle = async (buf) => {
        const subtle = globalThis.crypto?.subtle;
        if (!subtle || buf.length < 16 || (buf.length % 16) !== 0) return null;
        try {
            const cryptoKey = await subtle.importKey('raw', key, { name: 'AES-CBC' }, false, ['decrypt']);
            const plainBuf = await subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, buf);
            const plain = new Uint8Array(plainBuf);
            return isAcceptable(plain) ? plain : null;
        } catch (_) {
            return null;
        }
    };

    const tryPure = (buf, allowUnpadded) => {
        if (buf.length < 16 || (buf.length % 16) !== 0) return null;
        try {
            const plain = decryptAes128CbcPure(buf, key, iv, { allowUnpadded });
            return isAcceptable(plain) ? plain : null;
        } catch (_) {
            return null;
        }
    };

    // 1. 常规解密（先 hardware subtle，再纯 JS PKCS#7）
    const s1 = await trySubtle(ct);
    if (s1) return s1;

    const p1 = tryPure(ct, false);
    if (p1) return p1;

    // 2. 若密文外包 PNG 伪装壳，剥离壳后再解密
    const stripped = stripPngOuterWrapper(ct);
    if (stripped) {
        const s2 = await trySubtle(stripped);
        if (s2) return s2;
        const p2 = tryPure(stripped, false);
        if (p2) return p2;
        if (typeof validateMedia === 'function') {
            const p2u = tryPure(stripped, true);
            if (p2u) return p2u;
        }
    }

    // 3. 非标准填充（如零填充/截断填充）兜底，必须经媒体魔数验证通过
    if (typeof validateMedia === 'function') {
        const p3 = tryPure(ct, true);
        if (p3) return p3;
    }

    throw new Error('AES_DECRYPT_FAILED');
}
