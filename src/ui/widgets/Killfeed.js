/**
 * Killfeed — top right, monospace, newest at the bottom, gone after 5 s.
 *
 * Rows are created on the event (a kill is a rare thing — a handful per minute)
 * and never touched again except for one class toggle to fade them out, so the
 * feed costs literally nothing per frame.
 *
 * Attribution: `actor:death` does not name the weapon, so the feed keeps a
 * 250 ms memory of the last thing the player did — fired weapon X, threw a
 * grenade, swung the knife — and a 400 ms memory of headshots per actor, which
 * is how the HS marker lands on the right row.
 */

import { el, esc, pad2 } from './util.js';

const CLS_GLYPH = {
  rifle: 'AR', smg: 'SMG', shotgun: 'SG', sniper: 'SR', pistol: 'PST', melee: 'KNF',
};
const AI_GLYPH = {
  ak_rifle: 'AR', smg: 'SMG', dmr: 'DMR', lmg: 'LMG', shotgun: 'SG', pistol: 'PST',
};

export class Killfeed {
  constructor(ctx, root) {
    this.ctx = ctx;
    this.node = el('div', 'bo-kf', root);
    this.rows = [];

    this._lastWeapon = null;
    this._lastWeaponT = -99;
    this._explosionT = -99;
    this._meleeT = -99;
    this._headActor = null;
    this._headT = -99;
    this._lastAttacker = null;
    this._lastAttackerT = -99;
    this._lastAiWeapon = null;
    this.t = 0;

    const ev = ctx.events;
    this._h = {
      'weapon:fire': (p) => {
        this._lastWeapon = (p && p.weapon) || null;
        this._lastWeaponT = this.t;
      },
      'weapon:melee': () => { this._meleeT = this.t; },
      'explosion': () => { this._explosionT = this.t; },
      'hit:actor': (p) => {
        if (!p || !p.isHeadshot) return;
        this._headActor = p.actor;
        this._headT = this.t;
      },
      'actor:death': (p) => this._onActorDeath(p),
      'ai:fire': (p) => {
        if (!p || !p.actor) return;
        this._lastAttacker = p.actor;
        this._lastAttackerT = this.t;
        this._lastAiWeapon = (p.weapon && p.weapon.name) || null;
      },
      'ai:melee': (p) => {
        if (!p || !p.actor) return;
        this._lastAttacker = p.actor;
        this._lastAttackerT = this.t;
        this._lastAiWeapon = 'knife';
      },
      'player:died': () => this._onPlayerDeath(),
    };
    if (ev) for (const k in this._h) ev.on(k, this._h[k]);
  }

  layout() { /* CSS-scaled */ }

  /** Who killed the player, and with what — also used by the death screen. */
  lastAttacker() {
    if (!this._lastAttacker) return null;
    if (this.t - this._lastAttackerT > 6) return null;
    return {
      actor: this._lastAttacker,
      name: this._actorName(this._lastAttacker),
      weapon: AI_GLYPH[this._lastAiWeapon] || 'AR',
      weaponLong: this._aiWeaponLong(this._lastAiWeapon),
      distance: this._distanceTo(this._lastAttacker),
    };
  }

  _aiWeaponLong(n) {
    switch (n) {
      case 'ak_rifle': return 'AK-PATTERN RIFLE';
      case 'smg': return 'SUBMACHINE GUN';
      case 'dmr': return 'MARKSMAN RIFLE';
      case 'lmg': return 'LIGHT MACHINE GUN';
      case 'knife': return 'BLADE';
      default: return 'SMALL ARMS';
    }
  }

  _distanceTo(actor) {
    const pl = this.ctx.player;
    if (!pl || !pl.position || !actor || !actor.position) return 0;
    const dx = actor.position.x - pl.position.x;
    const dy = actor.position.y - pl.position.y;
    const dz = actor.position.z - pl.position.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  _actorName(a) {
    const def = a && a.def;
    const n = (def && (def.name || def.id)) || 'HOSTILE';
    return String(n).toUpperCase() + ' ' + pad2((a && a.id) || 0);
  }

  _playerGlyph() {
    if (this.t - this._explosionT < 0.3) return 'FRAG';
    if (this.t - this._meleeT < 0.5) return 'KNF';
    const def = this._lastWeapon
      || (this.ctx.weapons && (this.ctx.weapons.def || (this.ctx.weapons.current && this.ctx.weapons.current.def)));
    if (!def) return 'AR';
    return CLS_GLYPH[def.cls] || 'AR';
  }

  _onActorDeath(p) {
    if (!p || !p.actor) return;
    const byPlayer = p.byPlayer !== false;
    const head = this._headActor === p.actor && (this.t - this._headT) < 0.5;
    this.push({
      killer: byPlayer ? 'YOU' : 'HOSTILE',
      victim: this._actorName(p.actor),
      glyph: byPlayer ? this._playerGlyph() : 'AR',
      head,
      mine: byPlayer,
      dead: false,
    });
  }

  _onPlayerDeath() {
    const a = this.lastAttacker();
    this.push({
      killer: a ? a.name : 'HOSTILE',
      victim: 'YOU',
      glyph: a ? a.weapon : 'AR',
      head: false,
      mine: false,
      dead: true,
    });
  }

  /** @param {{killer:string,victim:string,glyph:string,head:boolean,mine:boolean,dead:boolean}} r */
  push(r) {
    const row = el('div', (r.mine ? 'you' : '') + (r.dead ? ' dead' : ''), this.node);
    row.innerHTML = '<b>' + esc(r.killer) + '</b><s>&#187;&nbsp;' + esc(r.glyph)
      + '&nbsp;&#187;</s><b>' + esc(r.victim) + '</b>'
      + (r.head ? '<i>HS</i>' : '');
    // Two frames of settle before the fade-in class, so the transition runs.
    requestAnimationFrame(() => row.classList.add('on'));
    this.rows.push({ node: row, t: 5.0 });
    while (this.rows.length > 6) {
      const old = this.rows.shift();
      if (old.node.parentNode) old.node.parentNode.removeChild(old.node);
    }
  }

  clear() {
    for (const r of this.rows) if (r.node.parentNode) r.node.parentNode.removeChild(r.node);
    this.rows.length = 0;
  }

  /** 4 Hz retire pass; no per-frame work at all. */
  update(dt) {
    this.t += dt;
    if (!this.rows.length) return;
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const r = this.rows[i];
      r.t -= dt;
      if (r.t <= 0.22 && !r.fading) { r.fading = true; r.node.classList.remove('on'); }
      if (r.t <= 0) {
        if (r.node.parentNode) r.node.parentNode.removeChild(r.node);
        this.rows.splice(i, 1);
      }
    }
  }

  dispose() {
    const ev = this.ctx.events;
    if (ev) for (const k in this._h) ev.off(k, this._h[k]);
    this.clear();
    if (this.node.parentNode) this.node.parentNode.removeChild(this.node);
  }
}
