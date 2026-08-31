/**
 * Death screen — slow, heavy, desaturated.
 *
 * The world keeps rendering underneath (the corpse camera is still tumbling);
 * the scrim greys and dims it with a backdrop-filter rather than covering it, so
 * the player watches their own death rather than a modal.
 *
 * Timings are deliberately long: the headline takes 1.5 s to arrive, the rule
 * wipes over 0.9 s, the killer block at 0.95 s, the respawn prompt at 1.9 s.
 * Nothing here should feel snappy.
 */

import { Screen } from './Screen.js';
import { el, setText } from '../widgets/util.js';

export class DeathScreen extends Screen {
  /**
   * @param {object} ctx
   * @param {HTMLElement} parent
   * @param {() => void} onRespawn
   */
  constructor(ctx, parent, onRespawn) {
    super(ctx, parent, 'bo-death', 'dead');
    this.onRespawn = onRespawn;
    this._corners(22);
    el('div', 'bo-stamp', this.node, 'STATUS &#183; <em>K.I.A.</em>');

    const b = el('div', 'body', this.node);
    this.kia = el('div', 'kia', b, 'Killed in action');
    el('div', 'bar', b);
    const by = el('div', 'by', b);
    this.elCap = el('div', 'cap', by, 'Killed by');
    this.elWho = el('div', 'who', by, 'Hostile forces');
    this.elWith = el('div', 'with', by, 'Small arms fire');

    const prompt = el('div', 'prompt', this.node);
    el('span', 'bo-key', prompt, 'SPACE');
    el('span', null, prompt, 'Redeploy');

    this._armed = false;
    this._key = (e) => {
      if (!this.visible || !this._armed) return;
      if (e.code === 'Space' || e.code === 'Enter' || e.code === 'KeyR') this._respawn();
    };
    this._click = () => { if (this.visible && this._armed) this._respawn(); };
    window.addEventListener('keydown', this._key);
    this.node.addEventListener('mousedown', this._click);
  }

  /** @param {{name:string,weaponLong:string,distance:number}|null} killer */
  setKiller(killer) {
    if (!killer) {
      setText(this.elWho, 'HOSTILE FORCES');
      setText(this.elWith, 'SMALL ARMS FIRE');
      return;
    }
    setText(this.elWho, killer.name || 'HOSTILE');
    const d = killer.distance > 0 ? ' · ' + Math.round(killer.distance) + ' M' : '';
    setText(this.elWith, (killer.weaponLong || 'SMALL ARMS') + d);
  }

  onShow() {
    this._armed = false;
    // Do not let a held mouse button from the fight skip the whole beat.
    this._armT = setTimeout(() => { this._armed = true; }, 1900);
  }

  onHide() {
    clearTimeout(this._armT);
    this._armed = false;
  }

  _respawn() {
    this._armed = false;
    if (this.onRespawn) this.onRespawn();
  }

  dispose() {
    window.removeEventListener('keydown', this._key);
    this.node.removeEventListener('mousedown', this._click);
    clearTimeout(this._armT);
    super.dispose();
  }
}

export default DeathScreen;
