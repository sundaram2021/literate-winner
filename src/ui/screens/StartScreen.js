/**
 * Start screen — the first impression.
 *
 * Full-bleed over the live render (the engine keeps running behind it, so the
 * world is moving, not a frozen screenshot). Typography deliberately matches the
 * boot screen: the same 0.42em tracked uppercase treatment, the same off-white,
 * the same monospace sub-labels.
 *
 * The deploy affordance is LOAD-BEARING: it must call `input.requestLock()` and
 * `audio.resume()` from inside the click handler, because a WebAudio context
 * cannot be created — let alone resumed — without a user gesture. Anything that
 * defers those two calls out of the gesture silently kills all sound.
 */

import { Screen } from './Screen.js';
import { el } from '../widgets/util.js';

const CONTROLS = [
  ['W A S D', 'Move'],
  ['MOUSE', 'Look'],
  ['LMB', 'Fire'],
  ['RMB', 'Aim down sight'],
  ['SHIFT', 'Sprint'],
  ['CTRL / C', 'Crouch'],
  ['SPACE', 'Jump / mantle'],
  ['R', 'Reload'],
  ['1 2 3 / Q', 'Weapon'],
  ['G', 'Frag (hold to cook)'],
  ['F', 'Melee'],
  ['E', 'Hold breath (scoped)'],
  ['L', 'Flashlight'],
  ['ESC', 'Pause'],
];

export class StartScreen extends Screen {
  /**
   * @param {object} ctx
   * @param {HTMLElement} parent
   * @param {() => void} onDeploy
   */
  constructor(ctx, parent, onDeploy) {
    super(ctx, parent, 'bo-start', '');
    this.onDeploy = onDeploy;
    this._corners(22);

    el('div', 'bo-stamp', this.node,
      'TASK FORCE BLACKOUT &#183; <em>MISSION 04</em> &#183; CLASSIFIED');

    const body = el('div', 'body', this.node);
    el('div', 'bo-h1', body, 'Operation');
    el('div', 'bo-h2', body, 'Blackout');
    el('div', 'bo-rule', body).style.margin = 'calc(20px * var(--s)) 0 0';

    const brief = el('div', 'brief', body);
    const dl = el('dl', null, brief);
    const row = (k, v) => { el('dt', null, dl, k); el('dd', null, dl, v); };
    row('Location', (ctx.level && ctx.level.name) || 'Al-Raqib Crossing');
    row('Time', '04:12 Local');
    row('Weather', 'Clear · Dust Haze');
    row('Support', 'None · You are alone');

    el('p', null, body,
      'The crossing is held by an irregular squad with rooftop overwatch on the '
      + 'east row and a machine gun sited on the bridge deck. '
      + '<b>Clear the crossing and hold it.</b> Radio chatter is being intercepted — '
      + 'their callouts will appear on your feed, so listen to what they tell each other.');

    const c = el('div', 'bo-ctrls', this.node);
    el('div', 'hd', c, 'Controls');
    for (const [k, v] of CONTROLS) {
      const d = el('div', null, c);
      el('k', null, d, k);
      el('v', null, d, v);
    }

    const dep = el('div', 'bo-deploy', this.node);
    const box = el('div', 'box', dep);
    el('u', null, box); el('u', null, box); el('u', null, box); el('u', null, box);
    el('span', null, box, 'Click to deploy');
    el('div', 'hint', dep, 'Pointer lock &#183; audio initialises on click');

    // The whole screen is the button — misclicking the affordance must not be
    // the reason a player thinks the game is broken.
    this._click = (e) => {
      if (e && e.target && e.target.closest && e.target.closest('.bo-btn')) return;
      this.deploy();
    };
    this.node.addEventListener('mousedown', this._click);
  }

  deploy() {
    const ctx = this.ctx;
    // Order matters: resume audio inside the gesture, then take the pointer.
    try { ctx.audio && ctx.audio.resume && ctx.audio.resume(); } catch (e) { /* stub */ }
    try { ctx.input && ctx.input.requestLock && ctx.input.requestLock(); } catch (e) { /* stub */ }
    if (this.onDeploy) this.onDeploy();
  }

  dispose() {
    this.node.removeEventListener('mousedown', this._click);
    super.dispose();
  }
}

export default StartScreen;
