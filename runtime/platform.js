// The embedded isolate has no browser APIs, host IO or node globals.
if (!globalThis.atob) {
    globalThis.atob = raw => {
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        let bits = 0, pending = 0, result = '';
        for (const ch of raw) {
            if (ch === '=') break;
            const value = alphabet.indexOf(ch);
            if (value < 0) throw Error('Invalid embedded kernel');
            pending = pending << 6 | value;
            bits += 6;
            if (bits >= 8) result += String.fromCharCode((pending >>> (bits -= 8)) & 255);
        }
        return result;
    };
}
