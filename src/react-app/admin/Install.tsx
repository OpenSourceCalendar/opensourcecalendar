import { useEffect, useState } from "react";
import { Dialog } from "./Dialog";
import { Icon } from "./Icon";

/** Chrome and Edge only: the browser's own install question, held until the button is tapped. */
interface InstallPrompt extends Event {
  prompt: () => Promise<unknown>;
}

// It can arrive before anything that asks it is on the screen, so it's kept here.
let waiting: InstallPrompt | null = null;
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((update) => update());

/** Makes the owner screens installable. Added here, not in index.html, so a booking page never offers itself to a customer. */
export function offerInstall(): () => void {
  const link = Object.assign(document.createElement("link"), { rel: "manifest", href: "/manifest.webmanifest" });
  const title = Object.assign(document.createElement("meta"), { name: "apple-mobile-web-app-title", content: "OS Calendar" });
  document.head.append(link, title);
  const hold = (e: Event) => {
    e.preventDefault();
    waiting = e as InstallPrompt;
    changed();
  };
  const done = () => {
    waiting = null;
    changed();
  };
  window.addEventListener("beforeinstallprompt", hold);
  window.addEventListener("appinstalled", done);
  return () => {
    link.remove();
    title.remove();
    window.removeEventListener("beforeinstallprompt", hold);
    window.removeEventListener("appinstalled", done);
  };
}

/** The browser's install question, when there is one to ask. */
function useInstallPrompt(): (() => Promise<void>) | null {
  const [prompt, setPrompt] = useState(waiting);
  useEffect(() => {
    const update = () => setPrompt(waiting);
    listeners.add(update);
    update();
    return () => {
      listeners.delete(update);
    };
  }, []);
  if (!prompt) return null;
  return async () => {
    waiting = null; // the browser lets each question be asked once
    changed();
    await prompt.prompt();
  };
}

const installed = () =>
  window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

type Phone = "iphone" | "android" | null;
// An iPad calls itself a Mac; only its touch screen gives it away.
const phone: Phone =
  /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
    ? "iphone"
    : /Android/.test(navigator.userAgent)
      ? "android"
      : null;

/** Apple's own button pictures, so people can match what they see on the screen. */
function PhoneIcon({ name }: { name: "share" | "add" | "dots" | "menu" }) {
  const paths = {
    share: "M12 15V3M8 6.5 12 2.5l4 4M8 10H6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-2",
    add: "M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3zM12 8v8M8 12h8",
    dots: "M5 12h.01M12 12h.01M19 12h.01",
    menu: "M12 5v.01M12 12v.01M12 19v.01",
  };
  const bold = name === "dots" || name === "menu";
  return (
    <span className="install-icon" aria-hidden="true">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={bold ? 3.5 : 1.8} strokeLinecap="round" strokeLinejoin="round">
        <path d={paths[name]} />
      </svg>
    </span>
  );
}

function Steps({ on }: { on: "iphone" | "android" }) {
  return on === "iphone" ? (
    <>
      <ol className="install-steps">
        <li>
          <span>Tap the <strong>Share</strong> button in Safari</span>
          <PhoneIcon name="share" />
        </li>
        <li>
          <span>Scroll down and tap <strong>Add to Home Screen</strong></span>
          <PhoneIcon name="add" />
        </li>
        <li>
          <span>Tap <strong>Add</strong>, then open <strong>OS Calendar</strong> from your home screen</span>
          <img className="install-icon" src="/apple-touch-icon.png" alt="" />
        </li>
      </ol>
      <p className="muted small">No Share button? Tap the three dots first. You may need to log in once more in the app: use your password or Google.</p>
    </>
  ) : (
    <ol className="install-steps">
      <li>
        <span>Tap the <strong>three dots</strong> in Chrome</span>
        <PhoneIcon name="menu" />
      </li>
      <li>
        <span>Tap <strong>Install app</strong> or <strong>Add to Home screen</strong></span>
        <PhoneIcon name="add" />
      </li>
      <li>
        <span>Open <strong>OS Calendar</strong> from your home screen</span>
        <img className="install-icon" src="/apple-touch-icon.png" alt="" />
      </li>
    </ol>
  );
}

/**
 * "Get the app" on a phone: asks the browser's install question, or opens the steps for this phone.
 * `offer` is false on a computer and once the app is on the home screen.
 */
export function useGetApp() {
  const ask = useInstallPrompt();
  const [steps, setSteps] = useState(false);
  return {
    offer: phone !== null && !installed() && window.self === window.top,
    open: () => (ask ? void ask() : setSteps(true)),
    dialog: steps && phone && (
      <Dialog kind="modal" title="Put the app on your phone" onClose={() => setSteps(false)}>
        <Steps on={phone} />
      </Dialog>
    ),
  };
}

const HIDDEN = "bc_app_bar_hidden";

/** The bar at the top of the dashboard on a phone. Closing it is remembered; the menu keeps its own link. */
export function GetAppBar({ onOpen }: { onOpen: () => void }) {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(HIDDEN) === "1";
    } catch {
      return false;
    }
  });
  if (hidden) return null;
  return (
    <div className="app-bar">
      <img src="/apple-touch-icon.png" alt="" width={36} height={36} />
      <span>Your calendar on your home screen</span>
      <button type="button" className="btn btn-primary btn-auto" onClick={onOpen}>Get the app</button>
      <button
        type="button"
        className="icon-btn"
        aria-label="Hide"
        onClick={() => {
          setHidden(true);
          try {
            localStorage.setItem(HIDDEN, "1");
          } catch {
            /* storage blocked: hidden until the next load */
          }
        }}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}

/** The same on the Account page, where a computer sees the steps for both phones. */
export function InstallCard() {
  const ask = useInstallPrompt();
  if (installed()) return null;
  return (
    <section className="card settings" aria-labelledby="acct-install">
      <h2 className="card-title" id="acct-install">Get the app</h2>
      <p className="muted small">Open your calendar from your home screen, full screen like an app.</p>
      {ask && (
        <button type="button" className="btn btn-primary btn-auto" onClick={() => void ask()}>{phone ? "Get the app" : "Install on this computer"}</button>
      )}
      {phone ? (
        !ask && <Steps on={phone} />
      ) : (
        <>
          <p className="small">On your phone, log in to this page, then:</p>
          <h3 className="label">iPhone</h3>
          <Steps on="iphone" />
          <h3 className="label">Android</h3>
          <Steps on="android" />
        </>
      )}
    </section>
  );
}
