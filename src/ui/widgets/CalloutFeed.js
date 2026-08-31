/**
 * Callout feed — enemy radio chatter as campaign-style subtitles, bottom left.
 *
 * The AI emits `ai:callout` with a tag and nothing else; the audio layer plays a
 * wordless radio-filtered stinger. So THIS TEXT is the only thing that carries
 * the meaning, and it is what makes the squad read as thinking. Every tag gets
 * several variants, and the ones that describe a direction get a real bearing
 * computed from the caller's position to the player — so "Contact, west side!"
 * is actually true.
 *
 * Rows are created on the event and removed on a timer. Zero per-frame cost.
 */

import { el, esc, pad2 } from './util.js';

const DIRS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

const LINES = {
  spotted: [
    'Contact! {d} side!',
    'Eyes on — {d} of me!',
    'Tango spotted, {d}!',
    'Contact front — engaging!',
    'I see him! {d}, moving!',
  ],
  reloading: [
    'Reloading — cover me!',
    'Changing mags, hold him!',
    'Dry! Reloading!',
    'Reloading — keep him down!',
  ],
  flanking: [
    'Flanking {d}!',
    'Taking his flank — go!',
    'Going wide, {d} side!',
    "I'm coming around on him!",
  ],
  grenade: [
    'Frag out!',
    'Grenade — out!',
    'Cooking one — get down!',
    'Frag in the hole!',
  ],
  mandown: [
    'Man down!',
    "He's hit — man down!",
    'We lost one — push him!',
    'Casualty! Watch that angle!',
  ],
  suppressing: [
    'Suppressing — move up!',
    'Keep his head down!',
    'Laying fire — go, go!',
    "Pinning him — take the flank!",
  ],
  lost: [
    'Lost visual!',
    "He's off my sights — watch it!",
    "Where'd he go? Stay sharp.",
  ],
  pinned: [
    "I'm pinned! Need support!",
    "Can't move — too much fire!",
    'Taking heavy fire!',
  ],
  coverme: [
    'Cover me!',
    "Cover — I'm exposed!",
    "Give me fire, I'm moving!",
  ],
  charge: [
    'Rushing him — go!',
    'On him! Close it down!',
    'Push! Push!',
  ],
  searching: [
    'Sweeping the sector.',
    'Check the corners.',
    'He was right here. Find him.',
  ],
  movingup: [
    'Moving up!',
    'Pushing forward — with me!',
    'Advancing on his position!',
  ],
};

const WARN = { grenade: 1, mandown: 1, charge: 1 };

export class CalloutFeed {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.node = el('div', 'bo-co', root);
    this.rows = [];
    this._gap = 0;
    this._last = '';

    this._onCallout = (p) => this.push(p);
    if (ctx.events) ctx.events.on('ai:callout', this._onCallout);
  }

  layout() { /* CSS-scaled */ }

  _pick(arr) {
    const rng = this.ctx.rng;
    const r = typeof rng === 'function' ? rng() : Math.random();
    return arr[Math.min(arr.length - 1, Math.floor(r * arr.length))];
  }

  /** 8-point bearing from the caller toward the player. */
  _dirWord(actor) {
    const pl = this.ctx.player;
    if (!pl || !pl.position || !actor || !actor.position) return 'that';
    const dx = pl.position.x - actor.position.x;
    const dz = pl.position.z - actor.position.z;
    if (Math.abs(dx) + Math.abs(dz) < 0.5) return 'right on me';
    let deg = Math.atan2(dx, -dz) * 180 / Math.PI;      // 0 = north (-Z), 90 = east
    if (deg < 0) deg += 360;
    return DIRS[Math.round(deg / 45) % 8];
  }

  push(p) {
    if (!p || !p.tag) return;
    const bank = LINES[p.tag];
    if (!bank) return;
    if (this._gap > 0) return;                 // never two subtitles in one breath
    this._gap = 0.4;

    let line = this._pick(bank);
    if (line === this._last && bank.length > 1) line = this._pick(bank);
    this._last = line;
    if (line.indexOf('{d}') >= 0) {
      const d = this._dirWord(p.actor);
      line = line.replace('{d}', d);
    }
    line = line.charAt(0).toUpperCase() + line.slice(1);

    const a = p.actor;
    const arch = (a && a.def && (a.def.name || a.def.id)) || p.archetype || 'hostile';
    const label = String(arch).toUpperCase() + ' ' + pad2((a && a.id) || 0);

    const row = el('div', WARN[p.tag] ? 'warn' : '', this.node);
    row.innerHTML = '<b>' + esc(label) + '</b>' + esc(line);
    requestAnimationFrame(() => row.classList.add('on'));
    this.rows.push({ node: row, t: 4.6 });
    while (this.rows.length > 3) {
      const old = this.rows.shift();
      if (old.node.parentNode) old.node.parentNode.removeChild(old.node);
    }
  }

  clear() {
    for (const r of this.rows) if (r.node.parentNode) r.node.parentNode.removeChild(r.node);
    this.rows.length = 0;
  }

  update(dt) {
    if (this._gap > 0) this._gap -= dt;
    if (!this.rows.length) return;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const r = this.rows[i];
      r.t -= dt;
      if (r.t <= 0.24 && !r.fading) { r.fading = true; r.node.classList.remove('on'); }
      if (r.t <= 0) {
        if (r.node.parentNode) r.node.parentNode.removeChild(r.node);
        this.rows.splice(i, 1);
      }
    }
  }

  dispose() {
    if (this.ctx.events) this.ctx.events.off('ai:callout', this._onCallout);
    this.clear();
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
  }
}
