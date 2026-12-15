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
  var viewer;

  function gone() {
    if (viewer) viewer.close();
    main.textContent = "This wave is no longer public.";
  }

  // Keep the original file link usable even if the browser cannot decode it.
  function fallback(element) {
    var media = element.closest(".media");
    if (media) media.replaceWith(media.querySelector(".media-info"));
  }
  document.addEventListener("error", function (event) {
    if (event.target instanceof Element) fallback(event.target);
  }, true);
  // A small image or video can have failed before this deferred script ran.
  main.querySelectorAll(".media img, .media video").forEach(function (element) {
    if (element.error || (element.complete && !element.naturalWidth)) fallback(element);
  });

  // Place the label below small pictures and short video players.
  function placeDetails(event) {
    var media = event.target.closest(".media");
    if (media) media.classList.toggle("small", media.offsetWidth < 240 || media.offsetHeight < 90);
  }
  document.addEventListener("pointerover", placeDetails);
  document.addEventListener("focusin", placeDetails);

  document.addEventListener("click", function (event) {
    var link = event.target.closest("a.picture");
    if (!link || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    viewer = document.createElement("dialog");
    viewer.className = "viewer";
    var image = link.querySelector("img").cloneNode();
    viewer.setAttribute("aria-label", image.alt);
    var close = document.createElement("button");
    close.textContent = "Close";
    close.onclick = function () { viewer.close(); };
    image.onclick = function () { image.classList.toggle("zoomed"); };
    viewer.onclose = function () {
      this.remove();
      viewer = null;
    };
    viewer.append(close, link.nextElementSibling.cloneNode(true), image);
    document.body.append(viewer);
    viewer.showModal();
  });

  function swap(text) {
    var next = new DOMParser().parseFromString(text, "text/html");
    var fresh = next.querySelector("main[data-path]");
    if (!fresh) {
      return;
    }
    var x = window.scrollX;
    var y = window.scrollY;
    if (viewer) viewer.close();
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
