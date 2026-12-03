// Facebook and Instagram links in the header, on every page that has one.
//
// Injected rather than pasted into eighteen HTML files: the two icons are a
// dozen lines of SVG each, and duplicating them means the next change to a URL
// or a label is eighteen edits with one of them missed. session.js already
// rewrites these same containers, so a JS-managed header is the existing
// pattern here rather than a new one.
//
// Icons are inline SVG in currentColor - no icon font, no external request, and
// they recolour with the header they sit in.
(function () {
  var LINKS = [
    {
      name: 'Facebook',
      href: 'https://www.facebook.com/profile.php?id=61591829660449',
      svg:
        '<path fill="currentColor" d="M13.4 21v-7.6h2.5l.4-2.9h-2.9V8.6c0-.8.2-1.4 1.4-1.4h1.6V4.6c-.3 0-1.2-.1-2.3-.1-2.3 0-3.9 1.4-3.9 4v2H7.8v2.9h2.4V21h3.2z"/>',
    },
    {
      name: 'Instagram',
      href: 'https://www.instagram.com/matchmaidnz/',
      svg:
        '<rect x="3.6" y="3.6" width="16.8" height="16.8" rx="4.8" fill="none" stroke="currentColor" stroke-width="1.8"/>' +
        '<circle cx="12" cy="12" r="3.9" fill="none" stroke="currentColor" stroke-width="1.8"/>' +
        '<circle cx="16.9" cy="7.1" r="1.15" fill="currentColor"/>',
    },
  ];

  function build() {
    var wrap = document.createElement('span');
    wrap.className = 'social-links';
    LINKS.forEach(function (l) {
      var a = document.createElement('a');
      a.className = 'social-link';
      a.href = l.href;
      a.target = '_blank';
      // noopener is the one that matters (the new tab must not get a handle on
      // this window); noreferrer keeps the analytics on their side honest.
      a.rel = 'noopener noreferrer';
      a.title = 'Match Maid on ' + l.name;
      // The link has no text, so it needs a name for a screen reader.
      a.setAttribute('aria-label', 'Match Maid on ' + l.name);
      a.innerHTML =
        '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">' + l.svg + '</svg>';
      wrap.appendChild(a);
    });
    return wrap;
  }

  function mount() {
    if (document.querySelector('.social-links')) return; // never twice
    // Pitch pages and portals put their nav in different containers; the splash
    // has neither, so it gets them under the masthead badges instead.
    var bar = document.querySelector('.pitch-top-right, .app-bar-right');
    if (bar) {
      // First child, so session.js appending "Log out" and the portal button
      // later keeps those as the rightmost - the actions people came for stay
      // where they expect them.
      bar.insertBefore(build(), bar.firstChild);
      return;
    }
    var mh = document.querySelector('.masthead .mh-inner');
    if (mh) {
      var el = build();
      el.classList.add('social-links-splash');
      mh.appendChild(el);
    }
  }

  if (document.readyState !== 'loading') mount();
  else document.addEventListener('DOMContentLoaded', mount);
})();

// The phone header: logo on the left, a menu button on the right, and
// everything else (greeting, links, log in/out, the social icons above) in a
// panel the button opens. Lives here because this file already runs on every
// page with a header.
//
// The links are not moved or copied. On a phone the CSS hides the existing
// right-hand container and, when open, shows it as the dropdown panel. So
// session.js and the portals can keep appending to it (Log out, the portal
// button, the greeting) and the menu picks them up for free. Desktop never
// sees the button: styles.css hides it above 768px.
(function () {
  function mountMenu() {
    var head = document.querySelector('.app-bar, .pitch-top');
    if (!head || head.querySelector('.nav-toggle')) return;
    var panel = head.querySelector('.app-bar-right, .pitch-top-right');
    if (!panel) return;
    if (!panel.id) panel.id = 'siteMenu';

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'nav-toggle';
    btn.setAttribute('aria-controls', panel.id);
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Menu');
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true" focusable="false">' +
      '<path class="nt-open" d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/>' +
      '<path class="nt-close" d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/>' +
      '</svg>';
    head.appendChild(btn);
    // The CSS hides the links only once this class is here, so if this
    // script never runs a phone still gets the (wrapped) links.
    head.classList.add('has-menu');

    function set(open) {
      head.classList.toggle('nav-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.setAttribute('aria-label', open ? 'Close menu' : 'Menu');
    }
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      set(!head.classList.contains('nav-open'));
    });
    // Tapping any link or button in the panel closes it (the portals' Log out
    // and the referral pill are buttons/links handled elsewhere - they still
    // fire, the menu just gets out of the way).
    panel.addEventListener('click', function (e) {
      if (e.target.closest('a, button')) set(false);
    });
    document.addEventListener('click', function (e) {
      if (head.classList.contains('nav-open') && !head.contains(e.target)) set(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && head.classList.contains('nav-open')) { set(false); btn.focus(); }
    });
    // Rotating to landscape / widening past the breakpoint: don't leave a
    // stale open state behind for when it narrows again.
    if (window.matchMedia) {
      var mq = window.matchMedia('(max-width: 768px)');
      var off = function () { if (!mq.matches) set(false); };
      if (mq.addEventListener) mq.addEventListener('change', off);
      else if (mq.addListener) mq.addListener(off);
    }
  }

  // The announcement bar: a short sentence-case version on phones, and an x
  // that hides it for good. The key carries the text, so a NEW announcement
  // shows again even to someone who dismissed the last one. analytics.js (in
  // the head, before the bar is drawn) hides it for anyone who has dismissed
  // any announcement, so a dismissed bar never flashes; this then un-hides it
  // if the text has changed since.
  function mountNotice() {
    var bar = document.querySelector('.notice-bar');
    if (!bar || bar.querySelector('.nb-close')) return;
    var long = bar.textContent.replace(/\s+/g, ' ').trim();
    var seen = null;
    try { seen = localStorage.getItem('mm-notice-off'); } catch (e) {}
    // Both ways: an ad blocker can stop analytics.js, and then this is the
    // only thing that hides a dismissed bar.
    document.documentElement.classList.toggle('nb-off', !!seen && seen === noticeKey(long));
    var au = /Sydney|Melbourne|Australia/.test(long);
    var short = au
      ? 'Now opening across Australia. Free for households, and never a commission on a job.'
      : 'Now open across New Zealand. Browse local cleaners, free for households and cleaners while we grow.';
    bar.textContent = '';
    var l = document.createElement('span');
    l.className = 'nb-long';
    l.textContent = long;
    var s = document.createElement('span');
    s.className = 'nb-short';
    s.textContent = short;
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'nb-close';
    x.setAttribute('aria-label', 'Dismiss announcement');
    x.innerHTML = '<span aria-hidden="true">×</span>';
    x.addEventListener('click', function () {
      try { localStorage.setItem('mm-notice-off', noticeKey(long)); } catch (e) {}
      document.documentElement.classList.add('nb-off');
    });
    bar.appendChild(l);
    bar.appendChild(s);
    bar.appendChild(x);
  }
  // A cheap, stable fingerprint of the text (must match analytics.js).
  function noticeKey(t) {
    var h = 0;
    for (var i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
    return String(h);
  }

  // Portal tabs scroll sideways on a phone. Whichever way a tab becomes active
  // (a tap, a deep link, a "view messages" button elsewhere on the page), slide
  // the row so it is in view. Watches the class rather than hooking each of
  // the places that switch tabs. Only the row scrolls, never the page.
  function mountTabs() {
    var row = document.querySelector('.portal-tabs');
    if (!row || !window.MutationObserver) return;
    function reveal() {
      if (row.scrollWidth <= row.clientWidth) return;
      var t = row.querySelector('.portal-tab.active');
      if (!t) return;
      var left = t.offsetLeft - row.offsetLeft, pad = 16;
      if (left < row.scrollLeft + pad || left + t.offsetWidth > row.scrollLeft + row.clientWidth - pad) {
        var to = Math.max(0, left - (row.clientWidth - t.offsetWidth) / 2);
        if (row.scrollTo) row.scrollTo({ left: to, behavior: 'smooth' });
        else row.scrollLeft = to;
      }
    }
    new MutationObserver(reveal).observe(row, { attributes: true, attributeFilter: ['class'], subtree: true });
    reveal();
  }

  function mountAll() { mountMenu(); mountNotice(); mountTabs(); }
  if (document.readyState !== 'loading') mountAll();
  else document.addEventListener('DOMContentLoaded', mountAll);
})();
