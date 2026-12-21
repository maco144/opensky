// The renderer sends 20 ms mono PCM16 blocks at the provider’s native rate.
function wave(data, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write("RIFF");
  h.writeUInt32LE(data.length + 36, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return "data:audio/wav;base64," + Buffer.concat([h, data]).toString("base64");
}
function isLoud(data) {
  let power = 0;
  for (let i = 0; i < data.length; i += 2) power += data.readInt16LE(i) ** 2;
  return power > (data.length / 2) * 380 ** 2;
}
class Speech {
  constructor(start, submit, prepare, rate = 24000) {
    this.rate = rate;
    this.pauseBlocks = 18;
    this.prepare = prepare;
    this.start = start;
    this.submit = submit;
    this.held = false; // a key is held: a pause does not end the sentence, letting go does
    this.reset();
  }
  reset() {
    this.parts = [];
    this.loud = 0;
    this.quiet = 0;
    this.active = false;
  }
  hold() {
    this.reset();
    this.held = true;
  }
  // The key is up. False when nothing was said.
  letGo() {
    this.held = false;
    const said = this.active;
    const audio = said && wave(Buffer.concat(this.parts), this.rate);
    this.reset();
    if (said) this.submit(audio);
    return said;
  }
  push(bytes) {
    const data = Buffer.from(bytes);
    if (data.length !== this.rate / 25) return;
    // Held past 30 s: what was said until then is kept for when the key comes up.
    if (this.held && this.parts.length >= 1490) return;
    const loud = isLoud(data);
    this.parts.push(data);
    if (!this.active) {
      if (this.parts.length > 14) this.parts.shift();
      this.loud = loud ? this.loud + 1 : 0;
      if (this.loud >= 4) {
        const prefix = this.parts;
        this.start();
        this.parts = prefix;
        this.active = true;
      }
    } else if (!this.held) {
      this.quiet = loud ? 0 : this.quiet + 1;
      // Hide the bar while waiting for the end of speech. The screenshot itself
      // is still acquired at submission so a resumed sentence gets a fresh view.
      if (this.quiet === this.pauseBlocks - 7) this.prepare?.();
      if (this.quiet >= this.pauseBlocks || this.parts.length >= 1500) {
        const audio = wave(Buffer.concat(this.parts), this.rate);
        this.reset();
        this.submit(audio);
      }
    }
  }
}
module.exports = { Speech, wave, isLoud };
