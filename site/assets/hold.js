/* Hold to confirm: the yellow fill of a hold button. It only ever moves by transform and opacity, which the browser
   animates on its own thread: it stays smooth while the page draws a chart, a hole or a quote.
     <button class="hold-b"><span>words</span><i aria-hidden="true"><b>the same words, dark</b></i></button>
     var fx = HoldFill(i);   fx.start(900);   fx.back();  (let go early)   fx.done();  (held to the end: it fades)
   The fill slides in from the left and its words slide the other way by as much, so they stand still while the edge
   passes over them. The page keeps the time itself; this is the picture. */
(function () {
'use strict';
window.HoldFill = function (el) {
  var words = el.firstElementChild, runs = [];
  if (!el.animate) return { start: function () { el.style.transform = 'none'; words.style.transform = 'none'; }, back: rest, done: rest };   // an old browser: full while held
  function rest() { el.style.transform = words.style.transform = ''; }
  function clear() { runs.forEach(function (a) { a.onfinish = null; a.cancel(); }); runs = []; }
  return {
    start: function (ms) {
      clear();
      var how = { duration: ms, easing: 'linear', fill: 'both' };
      runs = [el.animate([{ transform: 'translateX(-100%)' }, { transform: 'translateX(0)' }], how),
        words.animate([{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }], how)];
    },
    // back the way it came, faster, from wherever it is
    back: function () {
      // let go before its first frame: nothing to take back (and played backwards from 0 it would start full)
      if (!runs.length || !(runs[0].currentTime > 0)) { clear(); return; }
      runs.forEach(function (a) { a.updatePlaybackRate ? a.updatePlaybackRate(-4) : (a.playbackRate = -4); a.play(); });
      runs[0].onfinish = clear;
    },
    done: function () {
      if (!runs.length) return;
      runs.forEach(function (a) { a.finish(); });
      var out = el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: 'ease-out', fill: 'forwards' });
      runs.push(out); out.onfinish = clear;
    }
  };
};
})();
