// The public page of a wave: shows what changed without a reload. Asks
// for the version of the wave now and then while the page is looked at,
// and takes the page again when it is another. Without this script the
// page is whole; it only does not change by itself.
(function () {
  "use strict";
  var EVERY = 15000;
  var main = document.querySelector("main[data-path]");
  if (!main) {
    return;
  }
  var path = main.getAttribute("data-path");
  var busy = false;

  function gone() {
    main.textContent = "This wave is no longer public.";
  }

  function swap(text) {
    var next = new DOMParser().parseFromString(text, "text/html");
    var fresh = next.querySelector("main[data-path]");
    if (!fresh) {
      return;
    }
    var x = window.scrollX;
    var y = window.scrollY;
    main.replaceWith(fresh);
    main = fresh;
    document.title = next.title;
    window.scrollTo(x, y);
  }

  function check() {
    if (busy || document.hidden) {
      return;
    }
    busy = true;
    fetch(path + "/v", { cache: "no-store", credentials: "omit" })
      .then(function (response) {
        if (response.status === 404) {
          gone();
          return null;
        }
        return response.ok ? response.text() : null;
      })
      .then(function (version) {
        if (version === null || version === main.getAttribute("data-version")) {
          return null;
        }
        return fetch(path, { cache: "no-store", credentials: "omit" }).then(function (response) {
          if (response.status === 404) {
            gone();
            return null;
          }
          return response.ok ? response.text() : null;
        });
      })
      .then(function (text) {
        if (text) {
          swap(text);
        }
      })
      .catch(function () {
        // Offline or the server is away: the next round tries again.
      })
      .then(function () {
        busy = false;
      });
  }

  setInterval(check, EVERY);
  document.addEventListener("visibilitychange", check);
})();
