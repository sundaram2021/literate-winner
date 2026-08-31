/**
 * OPERATION BLACKOUT — HUD stylesheet.
 *
 * Exported as a string and injected once by HUD.init(), so styling stays
 * colocated with the widgets and index.html is never touched.
 *
 * DESIGN RULES enforced here, not by convention:
 *   - Nothing is fully opaque. Chrome sits at 55–80%, data at 80–92%.
 *   - One accent (amber). White is data. Red is danger and nothing else.
 *   - 1px hairlines only. No border-radius above 2px, no gradients on chrome,
 *     no box-shadows except tightly-scoped glows on live alerts.
 *   - Every number is `tabular-nums`, so digits never re-flow as they change.
 *   - Only `transform` and `opacity` are animated. Nothing here transitions a
 *     layout property.
 *   - `--s` is the HUD scale, written to #hud by HUD._resize() from the
 *     viewport height. Every dimension is px * var(--s), which keeps physical
 *     proportions identical from 1280x720 to 4K and at 21:9.
 */

export const HUD_CSS = /* css */ `
#hud{
  --s:1;
  --cond:"Rajdhani","DIN Condensed","DIN Alternate","Oswald","Roboto Condensed",
         "Archivo Narrow","Liberation Sans Narrow","Arial Narrow",var(--hud-font);
  --w:#e8e4dc;
  --w70:rgba(232,228,220,.70);
  --w55:rgba(232,228,220,.55);
  --w38:rgba(232,228,220,.38);
  --w14:rgba(232,228,220,.14);
  --amb:#ffb03a;
  --amb70:rgba(255,176,58,.70);
  --amb28:rgba(255,176,58,.28);
  --dgr:#ff3b30;
  --dgr70:rgba(255,59,48,.72);
  font-family:var(--cond);
  font-variant-numeric:tabular-nums;
  -webkit-font-smoothing:antialiased;
  text-rendering:optimizeLegibility;
}
#hud, #overlay{ font-variant-numeric:tabular-nums; }
#hud{ transition:opacity .22s linear; }
#hud.bo-quiet{ opacity:0; }
#hud .n{ font-variant-numeric:tabular-nums; font-feature-settings:"tnum" 1,"lnum" 1; }
#hud .lbl{
  font-size:calc(9px * var(--s)); letter-spacing:.26em; text-transform:uppercase;
  color:var(--w38); font-weight:600; line-height:1;
}
#hud .mono{ font-family:var(--mono); }
#hud .bo-w{ position:absolute; will-change:transform,opacity; }
#hud .bo-off{ opacity:0 !important; }
#hud .bo-gone{ display:none !important; }

/* ══════════════════════════════════════════════════════════ crosshair */
#hud .bo-x{
  position:absolute; left:50%; top:50%; width:0; height:0;
  color:var(--w); opacity:.82; transition:opacity .10s linear;
  /* a 1px HARD offset shadow — no blur, so the stroke stays pixel-crisp while
     staying readable against a blown-out sky */
  filter:drop-shadow(1px 1px 0 rgba(0,0,0,.55));
}
#hud .bo-x.hit{ color:#fff; }
#hud .bo-x.foe{ color:var(--amb); }
#hud .bo-x i{
  position:absolute; left:0; top:0; display:block;
  background:currentColor; will-change:transform;
}
#hud .bo-x .dot{
  position:absolute; left:0; top:0; width:1px; height:1px;
  background:currentColor; transform:translate3d(0,0,0); opacity:.9;
}

/* ══════════════════════════════════════════════════════════ hitmarkers */
#hud .bo-hm{ position:absolute; left:50%; top:50%; width:0; height:0; }
#hud .bo-hm b{
  position:absolute; left:0; top:0; width:0; height:0;
  will-change:transform,opacity; opacity:0;
}
#hud .bo-hm b i{
  position:absolute; left:0; top:0; display:block;
  width:1px; height:calc(7px * var(--s)); background:#fff;
  transform-origin:0 0;
}
#hud .bo-hm b.k i{ width:calc(2px * var(--s)); height:calc(10px * var(--s)); }
#hud .bo-hm b.h i{ background:var(--amb); }
#hud .bo-hm b.k i{ background:#fff; }

/* ══════════════════════════════════════════════════════════ score popups */
#hud .bo-xp{ position:absolute; left:50%; top:50%; width:0; height:0; }
#hud .bo-xp b{
  position:absolute; left:0; top:0; width:0; height:0; opacity:0;
  will-change:transform,opacity;
}
#hud .bo-xp s{
  position:absolute; left:0; top:0; white-space:nowrap; text-decoration:none;
  transform:translate3d(-50%,-50%,0);
  font-size:calc(12px * var(--s)); letter-spacing:.16em; font-weight:700;
  text-transform:uppercase; color:#fff;
  text-shadow:0 1px 3px rgba(0,0,0,.9),0 0 8px rgba(0,0,0,.5);
}
#hud .bo-xp s em{ font-style:normal; color:var(--amb); }

/* ══════════════════════════════════════════════════════ ammo / weapon */
#hud .bo-ammo{
  position:absolute; right:calc(30px * var(--s)); bottom:calc(24px * var(--s));
  text-align:right; opacity:.9; text-shadow:0 1px 3px rgba(0,0,0,.55);
}
#hud .bo-ammo .name{
  font-size:calc(11px * var(--s)); letter-spacing:.30em; font-weight:600;
  text-transform:uppercase; color:var(--w70); line-height:1;
  margin-bottom:calc(5px * var(--s)); padding-right:.30em;
}
#hud .bo-ammo .row{ display:flex; align-items:flex-end; justify-content:flex-end; gap:calc(7px * var(--s)); }
#hud .bo-ammo .mag{
  font-size:calc(31px * var(--s)); line-height:.86; font-weight:700;
  letter-spacing:.02em; color:var(--w);
}
#hud .bo-ammo .sep{
  width:1px; height:calc(15px * var(--s)); background:var(--w14);
  margin:0 calc(1px * var(--s)) calc(3px * var(--s));
}
#hud .bo-ammo .res{
  font-size:calc(14px * var(--s)); line-height:1; font-weight:600;
  color:var(--w55); padding-bottom:calc(2px * var(--s));
}
#hud .bo-ammo.low .mag{ color:var(--amb); animation:bo-lowpulse 1.05s steps(1,end) infinite; }
#hud .bo-ammo.dry .mag{ color:var(--dgr); animation:bo-lowpulse .5s steps(1,end) infinite; }
@keyframes bo-lowpulse{ 0%,60%{opacity:1} 61%,100%{opacity:.42} }
#hud .bo-ammo .meta{
  display:flex; align-items:center; justify-content:flex-end;
  gap:calc(8px * var(--s)); margin-top:calc(6px * var(--s));
}
#hud .bo-ammo .meta span{
  font-size:calc(9px * var(--s)); letter-spacing:.24em; text-transform:uppercase;
  color:var(--w38); font-weight:600; line-height:1;
}
#hud .bo-ammo .meta .mode{ color:var(--w70); }
#hud .bo-ammo .meta .gren{ color:var(--w55); }
#hud .bo-ammo .meta .gren.zero{ color:var(--w14); }
#hud .bo-ammo .rule{
  height:1px; background:var(--w14); margin-top:calc(6px * var(--s));
  width:calc(126px * var(--s)); margin-left:auto;
}
/* reload arc — sits left of the numbers, only visible mid-reload */
#hud .bo-rl{
  position:absolute; right:calc(186px * var(--s)); bottom:calc(30px * var(--s));
  display:flex; flex-direction:row-reverse; align-items:center;
  gap:calc(10px * var(--s));
  pointer-events:none; opacity:0; transition:opacity .12s linear;
}
#hud .bo-rl.on{ opacity:.95; }
#hud .bo-rl svg{ display:block; overflow:visible; }
#hud .bo-rl .txt{ text-align:right; }
#hud .bo-rl .trk{ fill:none; stroke:rgba(232,228,220,.13); stroke-width:1.5; }
#hud .bo-rl .arc{ fill:none; stroke:var(--amb); stroke-width:1.5; stroke-linecap:butt; }
#hud .bo-rl .cap{
  font-size:calc(8px * var(--s)); letter-spacing:.24em; color:var(--amb70);
  text-transform:uppercase; font-weight:600; white-space:nowrap;
  text-shadow:0 1px 2px rgba(0,0,0,.6);
}
#hud .bo-rl .shells{
  font-size:calc(13px * var(--s)); letter-spacing:.14em; color:var(--w);
  font-weight:700; white-space:nowrap; line-height:1.1;
  text-shadow:0 1px 2px rgba(0,0,0,.6);
}

/* ══════════════════════════════════════════════════════════════ health */
#hud .bo-lowhp{
  position:absolute; inset:0; opacity:0; will-change:opacity;
  background:
    radial-gradient(ellipse 96% 82% at 50% 50%,
      rgba(0,0,0,0) 48%, rgba(126,10,6,.32) 82%, rgba(150,12,8,.62) 100%);
}
#hud .bo-lowhp.beat{ animation:bo-beat 1s ease-out infinite; }
@keyframes bo-beat{ 0%{transform:scale(1.02)} 12%{transform:scale(1)} 100%{transform:scale(1.02)} }
#hud .bo-hp{
  position:absolute; left:calc(30px * var(--s)); bottom:calc(26px * var(--s));
  opacity:0; transition:opacity .28s linear; will-change:opacity;
  text-shadow:0 1px 3px rgba(0,0,0,.55);
}
#hud .bo-hp.on{ opacity:.92; }
#hud .bo-hp .top{ display:flex; align-items:flex-end; gap:calc(8px * var(--s)); }
#hud .bo-hp .val{
  font-size:calc(20px * var(--s)); line-height:.9; font-weight:700; color:var(--w);
}
#hud .bo-hp .cap{
  font-size:calc(8px * var(--s)); letter-spacing:.26em; text-transform:uppercase;
  color:var(--w38); font-weight:600; padding-bottom:calc(2px * var(--s));
}
#hud .bo-hp.crit .val{ color:var(--dgr); }
#hud .bo-hp.crit .cap{ color:var(--dgr70); }
#hud .bo-hp .segs{ display:flex; gap:calc(2px * var(--s)); margin-top:calc(6px * var(--s)); }
#hud .bo-hp .segs u{
  display:block; width:calc(13px * var(--s)); height:calc(2px * var(--s));
  background:var(--w14); text-decoration:none;
}
#hud .bo-hp .segs u.f{ background:var(--w70); }
#hud .bo-hp.crit .segs u.f{ background:var(--dgr70); }
#hud .bo-hp .arm{ display:flex; gap:calc(2px * var(--s)); margin-top:calc(2px * var(--s)); }
#hud .bo-hp .arm u{
  display:block; width:calc(13px * var(--s)); height:calc(1px * var(--s));
  background:rgba(79,216,232,.16); text-decoration:none;
}
#hud .bo-hp .arm u.f{ background:rgba(79,216,232,.62); }
#hud .bo-hp .regen{
  margin-top:calc(6px * var(--s)); font-size:calc(8px * var(--s));
  letter-spacing:.26em; text-transform:uppercase; color:var(--amb70);
  font-weight:600; opacity:0; transition:opacity .2s linear;
}
#hud .bo-hp .regen.on{ opacity:1; animation:bo-lowpulse 1.1s steps(1,end) infinite; }

/* ═════════════════════════════════════════════ directional indicators */
#hud .bo-dmg, #hud .bo-nade{
  position:absolute; left:50%; top:50%; width:0; height:0;
}
#hud .bo-dmg b, #hud .bo-nade b{
  position:absolute; left:0; top:0; width:0; height:0;
  will-change:transform,opacity; opacity:0;
}
/* the arc itself: a circle with only its top border painted, clipped to a
   ~40 degree segment at 12 o'clock. Sized by JS on resize. */
#hud .bo-dmg b i, #hud .bo-nade b i{
  position:absolute; left:0; top:0; display:block; box-sizing:border-box;
  border:2px solid transparent; border-top-color:#ff4a3a; border-radius:50%;
  clip-path:inset(0 41% 50% 41%); -webkit-clip-path:inset(0 41% 50% 41%);
  filter:drop-shadow(0 0 calc(3px * var(--s)) rgba(255,59,48,.55));
}
#hud .bo-nade b i{
  border-top-color:var(--amb);
  filter:drop-shadow(0 0 calc(3px * var(--s)) rgba(255,176,58,.55));
}
#hud .bo-nade b i{ animation:bo-nadepulse .40s steps(1,end) infinite; }
@keyframes bo-nadepulse{ 0%,55%{opacity:1} 56%,100%{opacity:.45} }

/* ════════════════════════════════════════════════════════════ killfeed */
#hud .bo-kf{
  position:absolute; right:calc(30px * var(--s)); top:calc(26px * var(--s));
  display:flex; flex-direction:column; align-items:flex-end;
  gap:calc(3px * var(--s)); width:calc(320px * var(--s));
}
#hud .bo-kf div{
  font-family:var(--mono); font-size:calc(10px * var(--s)); line-height:1.35;
  letter-spacing:.06em; color:var(--w70); white-space:nowrap; opacity:0;
  transition:opacity .22s linear; will-change:opacity;
  text-shadow:0 1px 2px rgba(0,0,0,.5);
}
#hud .bo-kf div.on{ opacity:.86; }
#hud .bo-kf b{ color:var(--w); font-weight:600; }
#hud .bo-kf s{ color:var(--w38); text-decoration:none; padding:0 .45em; }
#hud .bo-kf em{ font-style:normal; color:var(--amb); }
#hud .bo-kf i{ font-style:normal; color:var(--amb70); padding-left:.5em; }
#hud .bo-kf .you b{ color:var(--amb); }
#hud .bo-kf .dead b{ color:var(--dgr70); }

/* ═══════════════════════════════════════════════════════ callout feed */
#hud .bo-co{
  position:absolute; left:calc(30px * var(--s)); bottom:calc(114px * var(--s));
  display:flex; flex-direction:column; gap:calc(4px * var(--s));
  width:calc(430px * var(--s)); max-width:42vw;
}
#hud .bo-co div{
  font-size:calc(12px * var(--s)); line-height:1.25; letter-spacing:.05em;
  color:var(--w70); opacity:0; transition:opacity .2s linear; will-change:opacity;
  text-shadow:0 1px 3px rgba(0,0,0,.7);
}
#hud .bo-co div.on{ opacity:.9; }
#hud .bo-co b{
  color:var(--amb70); font-weight:600; font-size:calc(9px * var(--s));
  letter-spacing:.22em; text-transform:uppercase; padding-right:.7em;
}
#hud .bo-co div.warn b{ color:var(--dgr70); }
#hud .bo-co div.warn{ color:var(--w); }

/* ══════════════════════════════════════════════════════════ objective */
#hud .bo-obj{
  position:absolute; left:50%; top:calc(56px * var(--s));
  transform:translate3d(-50%,0,0); text-align:center; width:calc(520px * var(--s));
}
#hud .bo-obj .task{
  font-size:calc(11px * var(--s)); letter-spacing:.30em; text-transform:uppercase;
  color:var(--w70); font-weight:600; line-height:1;
  text-shadow:0 1px 3px rgba(0,0,0,.75);
}
#hud .bo-obj .sub{
  margin-top:calc(6px * var(--s)); display:flex; align-items:center;
  justify-content:center; gap:calc(9px * var(--s));
}
#hud .bo-obj .sub span{
  font-size:calc(9px * var(--s)); letter-spacing:.24em; text-transform:uppercase;
  color:var(--w55); font-weight:600; text-shadow:0 1px 3px rgba(0,0,0,.75);
}
#hud .bo-obj .sub b{ color:var(--amb70); font-weight:700; }
#hud .bo-obj .sub u{
  display:block; width:calc(1px * var(--s)); height:calc(8px * var(--s));
  background:var(--w14); text-decoration:none;
}

/* transient mission text — mechanical, not bouncy */
#hud .bo-mis{
  position:absolute; left:50%; top:31%; transform:translate3d(-50%,0,0);
  text-align:center; opacity:0; width:calc(720px * var(--s));
}
#hud .bo-mis.on{ animation:bo-misin .34s cubic-bezier(.16,.84,.24,1) forwards; }
#hud .bo-mis.out{ animation:bo-misout .30s linear forwards; }
@keyframes bo-misin{ 0%{opacity:0} 100%{opacity:1} }
@keyframes bo-misout{ 0%{opacity:1} 100%{opacity:0} }
#hud .bo-mis h2{
  font-size:calc(29px * var(--s)); font-weight:700; letter-spacing:.34em;
  text-transform:uppercase; color:#f2ede4; line-height:1; text-indent:.34em;
  text-shadow:0 2px 12px rgba(0,0,0,.6);
}
#hud .bo-mis .wipe{
  height:1px; background:var(--amb); margin:calc(11px * var(--s)) auto 0;
  width:calc(300px * var(--s)); transform:scaleX(0); transform-origin:50% 50%;
  opacity:.8;
}
#hud .bo-mis.on .wipe{ animation:bo-wipe .40s cubic-bezier(.12,.9,.16,1) .04s forwards; }
@keyframes bo-wipe{ 0%{transform:scaleX(0)} 100%{transform:scaleX(1)} }
#hud .bo-mis .sub2{
  margin-top:calc(9px * var(--s)); font-family:var(--mono);
  font-size:calc(10px * var(--s)); letter-spacing:.28em; text-transform:uppercase;
  color:var(--w55);
}
#hud .bo-mis.danger h2{ color:#ffd7cf; }
#hud .bo-mis.danger .wipe{ background:var(--dgr); }

/* ═══════════════════════════════════════════════════════════ compass */
#hud .bo-cmp{
  position:absolute; left:50%; top:calc(20px * var(--s));
  transform:translate3d(-50%,0,0);
  width:calc(258px * var(--s)); height:calc(22px * var(--s));
  overflow:hidden; opacity:.76; filter:drop-shadow(0 1px 2px rgba(0,0,0,.7));
  mask-image:linear-gradient(90deg,transparent,#000 16%,#000 84%,transparent);
  -webkit-mask-image:linear-gradient(90deg,transparent,#000 16%,#000 84%,transparent);
}
#hud .bo-cmp .strip{
  position:absolute; left:0; top:0; height:100%; will-change:transform;
}
#hud .bo-cmp .strip u{
  position:absolute; top:calc(11px * var(--s)); width:1px;
  height:calc(4px * var(--s)); background:var(--w55); text-decoration:none;
}
#hud .bo-cmp .strip u.maj{ height:calc(7px * var(--s)); background:var(--w70); }
#hud .bo-cmp .strip s{
  position:absolute; top:0; text-decoration:none; transform:translate3d(-50%,0,0);
  font-size:calc(10px * var(--s)); font-weight:700; letter-spacing:.10em;
  color:var(--w70);
}
#hud .bo-cmp .strip s.d{ font-size:calc(8px * var(--s)); color:var(--w38); font-weight:600; }
#hud .bo-cmp-pip{
  position:absolute; left:50%; top:calc(14px * var(--s));
  transform:translate3d(-50%,0,0);
  width:calc(1px * var(--s)); height:calc(9px * var(--s)); background:var(--amb);
  opacity:.85;
}

/* ═══════════════════════════════════════════════════════════ minimap */
#hud .bo-mm{
  position:absolute; left:calc(30px * var(--s)); top:calc(26px * var(--s));
  width:calc(138px * var(--s)); height:calc(138px * var(--s));
  overflow:hidden; opacity:.82;
  background:rgba(7,9,12,.34); border:1px solid var(--w14);
}
#hud .bo-mm .rot{
  position:absolute; left:50%; top:50%; width:0; height:0; will-change:transform;
}
#hud .bo-mm .rot canvas{
  position:absolute; left:0; top:0; will-change:transform;
  image-rendering:auto;
}
#hud .bo-mm .blip{
  position:absolute; left:0; top:0; width:calc(4px * var(--s)); height:calc(4px * var(--s));
  margin:calc(-2px * var(--s)) 0 0 calc(-2px * var(--s));
  background:var(--dgr); opacity:0; will-change:transform,opacity;
}
#hud .bo-mm .blip.fire{ box-shadow:0 0 calc(5px * var(--s)) rgba(255,59,48,.8); }
#hud .bo-mm .np{
  position:absolute; left:0; top:0; width:1px; height:calc(6px * var(--s));
  background:var(--w38); margin-left:0;
}
#hud .bo-mm .me{
  position:absolute; left:50%; top:50%; width:0; height:0; will-change:transform;
}
#hud .bo-mm .me .cone{
  position:absolute; left:0; top:0;
  width:calc(72px * var(--s)); height:calc(72px * var(--s));
  margin:calc(-36px * var(--s)) 0 0 calc(-36px * var(--s));
  background:conic-gradient(from -27deg, rgba(255,176,58,.22), rgba(255,176,58,.02) 54deg, rgba(255,176,58,0) 55deg);
  clip-path:circle(50% at 50% 50%);
}
#hud .bo-mm .me .arw{
  position:absolute; left:0; top:0;
  width:0; height:0; margin:calc(-5px * var(--s)) 0 0 calc(-4px * var(--s));
  border-left:calc(4px * var(--s)) solid transparent;
  border-right:calc(4px * var(--s)) solid transparent;
  border-bottom:calc(9px * var(--s)) solid var(--amb);
}
#hud .bo-mm-cap{
  position:absolute; left:calc(30px * var(--s));
  top:calc(170px * var(--s));
  font-family:var(--mono); font-size:calc(8px * var(--s)); letter-spacing:.22em;
  color:var(--w38); text-transform:uppercase; opacity:.9;
}

/* ═══════════════════════════════════════════════════ shared screen chrome */
#overlay{
  --s:1;
  --cond:"Rajdhani","DIN Condensed","DIN Alternate","Oswald","Roboto Condensed",
         "Archivo Narrow","Liberation Sans Narrow","Arial Narrow",var(--hud-font);
  --w:#e8e4dc; --w70:rgba(232,228,220,.70); --w55:rgba(232,228,220,.55);
  --w38:rgba(232,228,220,.38); --w14:rgba(232,228,220,.14);
  --amb:#ffb03a; --dgr:#ff3b30;
  font-family:var(--cond); align-items:stretch; justify-content:stretch;
}
#overlay .bo-scr{
  position:absolute; inset:0; opacity:0; transition:opacity .30s linear;
  display:none;
}
#overlay .bo-scr.on{ display:block; opacity:1; }
#overlay .bo-scrim{ position:absolute; inset:0; background:rgba(5,7,10,.58); }
#overlay .bo-scrim.blur{ backdrop-filter:blur(7px) saturate(.7); -webkit-backdrop-filter:blur(7px) saturate(.7); }
#overlay .bo-scrim.dead{
  background:rgba(6,4,4,.55);
  backdrop-filter:grayscale(.9) saturate(.25) blur(2px) brightness(.72);
  -webkit-backdrop-filter:grayscale(.9) saturate(.25) blur(2px) brightness(.72);
}
#overlay .bo-vig{
  position:absolute; inset:0; pointer-events:none;
  background:radial-gradient(ellipse 78% 70% at 50% 46%, rgba(0,0,0,0) 40%, rgba(3,4,6,.72) 100%);
}
#overlay .bo-stamp{
  position:absolute; left:calc(34px * var(--s)); top:calc(28px * var(--s));
  font-family:var(--mono); font-size:calc(9px * var(--s)); letter-spacing:.30em;
  color:var(--w38); text-transform:uppercase;
}
#overlay .bo-stamp em{ font-style:normal; color:var(--amb); }
#overlay .bo-corner{
  position:absolute; width:calc(15px * var(--s)); height:calc(15px * var(--s));
  border:0 solid var(--w14);
}
#overlay .bo-btn{
  display:block; width:100%; text-align:left; background:none; border:0;
  border-left:1px solid transparent; color:var(--w55);
  font-family:var(--cond); font-size:calc(15px * var(--s)); font-weight:600;
  letter-spacing:.26em; text-transform:uppercase; cursor:pointer;
  padding:calc(9px * var(--s)) calc(14px * var(--s));
  transition:color .12s linear, border-color .12s linear, background-color .12s linear;
}
#overlay .bo-btn:hover, #overlay .bo-btn:focus-visible{
  color:var(--w); border-left-color:var(--amb); background:rgba(255,176,58,.06);
  outline:none;
}
#overlay .bo-btn.dim{ font-size:calc(12px * var(--s)); color:var(--w38); }
#overlay .bo-btn.dim:hover{ color:var(--w70); }
#overlay .bo-h1{
  font-size:calc(15px * var(--s)); letter-spacing:.42em; text-transform:uppercase;
  color:var(--w38); font-weight:600; text-indent:.42em;
}
#overlay .bo-h2{
  font-size:calc(56px * var(--s)); letter-spacing:.30em; text-transform:uppercase;
  color:#f2ede4; font-weight:700; line-height:1; text-indent:.30em;
}
#overlay .bo-rule{ height:1px; background:var(--w14); }
#overlay .bo-key{
  font-family:var(--mono); font-size:calc(10px * var(--s)); letter-spacing:.14em;
  color:var(--amb); border:1px solid var(--amb28,rgba(255,176,58,.28));
  padding:calc(2px * var(--s)) calc(6px * var(--s));
}

/* ═══════════════════════════════════════════════════════ start screen */
#overlay .bo-start .body{
  position:absolute; left:calc(78px * var(--s)); top:50%;
  transform:translate3d(0,-58%,0); max-width:calc(660px * var(--s));
}
#overlay .bo-start .brief{
  margin-top:calc(26px * var(--s)); display:flex; gap:calc(30px * var(--s));
}
#overlay .bo-start .brief dl{ display:grid; grid-template-columns:auto auto; gap:calc(5px * var(--s)) calc(16px * var(--s)); }
#overlay .bo-start .brief dt{
  font-size:calc(9px * var(--s)); letter-spacing:.24em; text-transform:uppercase;
  color:var(--w38); font-weight:600;
}
#overlay .bo-start .brief dd{
  font-family:var(--mono); font-size:calc(10px * var(--s)); letter-spacing:.10em;
  color:var(--w70); text-transform:uppercase;
}
#overlay .bo-start p{
  margin-top:calc(22px * var(--s)); max-width:calc(468px * var(--s));
  font-size:calc(13px * var(--s)); line-height:1.75; letter-spacing:.05em;
  color:var(--w55);
}
#overlay .bo-start p b{ color:var(--w70); font-weight:600; }
#overlay .bo-ctrls{
  position:absolute; right:calc(78px * var(--s)); bottom:calc(104px * var(--s));
  display:grid; grid-template-columns:auto auto; column-gap:calc(46px * var(--s));
  row-gap:calc(6px * var(--s)); align-content:end;
}
#overlay .bo-ctrls > div{ display:flex; align-items:baseline; justify-content:space-between; gap:calc(16px * var(--s)); min-width:calc(200px * var(--s)); }
#overlay .bo-ctrls k{
  font-family:var(--mono); font-size:calc(10px * var(--s)); letter-spacing:.10em;
  color:var(--w70);
}
#overlay .bo-ctrls v{
  font-size:calc(9px * var(--s)); letter-spacing:.22em; text-transform:uppercase;
  color:var(--w38); font-weight:600;
}
#overlay .bo-ctrls .hd{
  grid-column:1 / -1; margin-bottom:calc(8px * var(--s));
  font-size:calc(9px * var(--s)); letter-spacing:.30em; color:var(--w38);
  text-transform:uppercase; font-weight:600;
}
#overlay .bo-deploy{
  position:absolute; left:0; right:0; bottom:calc(46px * var(--s));
  display:flex; flex-direction:column; align-items:center; gap:calc(11px * var(--s));
  cursor:pointer;
}
#overlay .bo-deploy .box{
  position:relative; padding:calc(13px * var(--s)) calc(40px * var(--s));
}
#overlay .bo-deploy .box span{
  font-size:calc(17px * var(--s)); letter-spacing:.40em; text-transform:uppercase;
  color:#f6f2e9; font-weight:700; text-indent:.40em;
}
#overlay .bo-deploy .box u{
  position:absolute; width:calc(13px * var(--s)); height:calc(13px * var(--s));
  text-decoration:none; border:1px solid var(--amb); opacity:.75;
}
#overlay .bo-deploy .box u:nth-child(1){ left:0; top:0; border-right:0; border-bottom:0; }
#overlay .bo-deploy .box u:nth-child(2){ right:0; top:0; border-left:0; border-bottom:0; }
#overlay .bo-deploy .box u:nth-child(3){ left:0; bottom:0; border-right:0; border-top:0; }
#overlay .bo-deploy .box u:nth-child(4){ right:0; bottom:0; border-left:0; border-top:0; }
#overlay .bo-deploy .box:after{
  content:""; position:absolute; left:calc(40px * var(--s)); right:calc(40px * var(--s));
  bottom:calc(6px * var(--s)); height:1px; background:var(--amb);
  transform:scaleX(.35); transform-origin:50% 50%;
  animation:bo-deploy 2.4s cubic-bezier(.4,0,.2,1) infinite;
}
@keyframes bo-deploy{ 0%,100%{transform:scaleX(.28); opacity:.55} 50%{transform:scaleX(1); opacity:1} }
#overlay .bo-deploy .hint{
  font-family:var(--mono); font-size:calc(9px * var(--s)); letter-spacing:.26em;
  color:var(--w38); text-transform:uppercase;
}

/* ══════════════════════════════════════════════════════════ pause menu */
#overlay .bo-pause .panel{
  position:absolute; left:calc(84px * var(--s)); top:50%;
  transform:translate3d(0,-50%,0); width:calc(360px * var(--s));
}
#overlay .bo-pause .panel .bo-rule{ margin:calc(20px * var(--s)) 0 calc(14px * var(--s)); }
#overlay .bo-pause .sub{
  margin-top:calc(10px * var(--s)); font-family:var(--mono);
  font-size:calc(10px * var(--s)); letter-spacing:.28em; color:var(--w38);
  text-transform:uppercase;
}
#overlay .bo-pause .foot{
  margin-top:calc(20px * var(--s)); font-family:var(--mono);
  font-size:calc(9px * var(--s)); letter-spacing:.20em; color:var(--w38);
}

/* ════════════════════════════════════════════════════════════ settings */
#overlay .bo-set .panel{
  position:absolute; left:calc(84px * var(--s)); top:50%;
  transform:translate3d(0,-50%,0); width:calc(560px * var(--s));
  max-height:86vh; overflow:auto; padding-right:calc(8px * var(--s));
}
#overlay .bo-set .grp{
  margin-top:calc(22px * var(--s)); font-size:calc(9px * var(--s));
  letter-spacing:.30em; text-transform:uppercase; color:var(--amb);
  font-weight:600; opacity:.8;
}
#overlay .bo-set .row{
  display:flex; align-items:center; justify-content:space-between;
  gap:calc(20px * var(--s)); padding:calc(9px * var(--s)) 0;
  border-bottom:1px solid rgba(232,228,220,.07);
}
#overlay .bo-set .row > label{
  font-size:calc(12px * var(--s)); letter-spacing:.20em; text-transform:uppercase;
  color:var(--w70); font-weight:600; flex:0 0 auto;
}
#overlay .bo-set .ctl{ display:flex; align-items:center; gap:calc(12px * var(--s)); }
#overlay .bo-set .num{
  font-family:var(--mono); font-size:calc(10px * var(--s)); color:var(--w);
  min-width:calc(46px * var(--s)); text-align:right; letter-spacing:.08em;
}
#overlay input[type=range]{
  -webkit-appearance:none; appearance:none; width:calc(210px * var(--s));
  height:calc(14px * var(--s)); background:transparent; cursor:pointer;
}
#overlay input[type=range]::-webkit-slider-runnable-track{
  height:1px; background:var(--w14);
}
#overlay input[type=range]::-webkit-slider-thumb{
  -webkit-appearance:none; appearance:none; width:calc(3px * var(--s));
  height:calc(13px * var(--s)); background:var(--amb); border:0; margin-top:calc(-6px * var(--s));
}
#overlay input[type=range]::-moz-range-track{ height:1px; background:var(--w14); }
#overlay input[type=range]::-moz-range-thumb{
  width:calc(3px * var(--s)); height:calc(13px * var(--s)); background:var(--amb);
  border:0; border-radius:0;
}
#overlay .bo-seg{ display:flex; }
#overlay .bo-seg button{
  background:none; border:1px solid var(--w14); border-right:0; color:var(--w38);
  font-family:var(--cond); font-size:calc(10px * var(--s)); font-weight:600;
  letter-spacing:.20em; text-transform:uppercase; cursor:pointer;
  padding:calc(6px * var(--s)) calc(12px * var(--s));
}
#overlay .bo-seg button:last-child{ border-right:1px solid var(--w14); }
#overlay .bo-seg button.sel{ color:var(--ink,#07090c); background:var(--amb); border-color:var(--amb); }
#overlay .bo-seg button:hover:not(.sel){ color:var(--w70); }
#overlay .bo-tgl{
  width:calc(34px * var(--s)); height:calc(14px * var(--s)); border:1px solid var(--w14);
  background:none; cursor:pointer; position:relative; padding:0;
}
#overlay .bo-tgl:after{
  content:""; position:absolute; left:calc(2px * var(--s)); top:calc(2px * var(--s));
  width:calc(13px * var(--s)); height:calc(8px * var(--s)); background:var(--w38);
  transition:transform .12s linear, background-color .12s linear;
}
#overlay .bo-tgl.on{ border-color:var(--amb); }
#overlay .bo-tgl.on:after{ background:var(--amb); transform:translate3d(calc(15px * var(--s)),0,0); }
#overlay .bo-set .foot{ display:flex; gap:calc(10px * var(--s)); margin-top:calc(22px * var(--s)); }
#overlay .bo-set .foot .bo-btn{ width:auto; }

/* ═══════════════════════════════════════════════════════ death screen */
#overlay .bo-death .body{
  position:absolute; left:0; right:0; top:38%; text-align:center;
}
#overlay .bo-death .kia{
  font-size:calc(44px * var(--s)); letter-spacing:.36em; text-transform:uppercase;
  color:#efe6e2; font-weight:700; line-height:1; text-indent:.36em;
  opacity:0; animation:bo-kia 1.5s cubic-bezier(.2,.8,.2,1) .25s forwards;
}
@keyframes bo-kia{ 0%{opacity:0} 100%{opacity:.95} }
#overlay .bo-death .bar{
  width:calc(240px * var(--s)); height:1px; background:var(--dgr); opacity:.5;
  margin:calc(20px * var(--s)) auto; transform:scaleX(0);
  animation:bo-wipe .9s cubic-bezier(.15,.9,.15,1) .5s forwards;
}
#overlay .bo-death .by{
  opacity:0; animation:bo-kia 1.2s linear .95s forwards;
}
#overlay .bo-death .by .cap{
  font-size:calc(9px * var(--s)); letter-spacing:.30em; text-transform:uppercase;
  color:var(--w38); font-weight:600;
}
#overlay .bo-death .by .who{
  margin-top:calc(9px * var(--s)); font-size:calc(19px * var(--s));
  letter-spacing:.26em; text-transform:uppercase; color:var(--w); font-weight:600;
}
#overlay .bo-death .by .with{
  margin-top:calc(7px * var(--s)); font-family:var(--mono);
  font-size:calc(10px * var(--s)); letter-spacing:.20em; color:var(--w55);
  text-transform:uppercase;
}
#overlay .bo-death .prompt{
  position:absolute; left:0; right:0; bottom:calc(58px * var(--s));
  text-align:center; opacity:0; animation:bo-kia 1s linear 1.9s forwards;
  cursor:pointer;
}
#overlay .bo-death .prompt span{
  font-size:calc(12px * var(--s)); letter-spacing:.30em; text-transform:uppercase;
  color:var(--w55); font-weight:600;
}
#overlay .bo-death .prompt .bo-key{ margin-right:calc(10px * var(--s)); }

/* ═══════════════════════════════════════════════════════ score summary */
#overlay .bo-sum .panel{
  position:absolute; left:50%; top:50%; transform:translate3d(-50%,-50%,0);
  width:calc(720px * var(--s)); text-align:left;
}
#overlay .bo-sum .grid{
  margin-top:calc(26px * var(--s)); display:grid;
  grid-template-columns:repeat(3,1fr); gap:calc(1px * var(--s));
  background:var(--w14);
}
#overlay .bo-sum .grid div{
  background:rgba(7,9,12,.72); padding:calc(15px * var(--s)) calc(17px * var(--s));
}
#overlay .bo-sum .grid dt{
  font-size:calc(9px * var(--s)); letter-spacing:.26em; text-transform:uppercase;
  color:var(--w38); font-weight:600;
}
#overlay .bo-sum .grid dd{
  margin-top:calc(8px * var(--s)); font-size:calc(27px * var(--s));
  line-height:1; color:var(--w); font-weight:700; letter-spacing:.02em;
}
#overlay .bo-sum .grid dd em{
  font-style:normal; font-size:calc(12px * var(--s)); color:var(--w38);
  letter-spacing:.14em; padding-left:calc(3px * var(--s));
}
#overlay .bo-sum .grid div.hi dd{ color:var(--amb); }
#overlay .bo-sum .foot{ display:flex; gap:calc(10px * var(--s)); margin-top:calc(24px * var(--s)); }
#overlay .bo-sum .foot .bo-btn{ width:auto; }

/* ══════════════════════════════════════════════════ narrow / short view */
@media (max-height:620px){
  #overlay .bo-ctrls{ display:none; }
  #overlay .bo-start p{ display:none; }
}
@media (max-width:900px){
  #overlay .bo-ctrls{ display:none; }
}
`;

export default HUD_CSS;
