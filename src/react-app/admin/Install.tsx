import { useEffect, useState } from "react";

/** Chrome and Edge only: the browser's own install question, held until the button is tapped. */
interface InstallPrompt extends Event {
  prompt: () => Promise<unknown>;
}

// It can arrive before the Account page is open, so it's kept here.
let waiting: InstallPrompt | null = null;
let changed: (() => void) | null = null;

/** Makes the owner screens installable. Added here, not in index.html, so a booking page never offers itself to a customer. */
export function offerInstall(): () => void {
  const link = Object.assign(document.createElement("link"), { rel: "manifest", href: "/manifest.webmanifest" });
  const title = Object.assign(document.createElement("meta"), { name: "apple-mobile-web-app-title", content: "OS Calendar" });
  document.head.append(link, title);
  const hold = (e: Event) => {
    e.preventDefault();
    waiting = e as InstallPrompt;
    changed?.();
  };
  const installed = () => {
    waiting = null;
    changed?.();
  };
  window.addEventListener("beforeinstallprompt", hold);
  window.addEventListener("appinstalled", installed);
  return () => {
    link.remove();
    title.remove();
    window.removeEventListener("beforeinstallprompt", hold);
    window.removeEventListener("appinstalled", installed);
  };
}

export function InstallCard() {
  const [prompt, setPrompt] = useState(waiting);
  useEffect(() => {
    changed = () => setPrompt(waiting);
    changed();
    return () => {
      changed = null;
    };
  }, []);

  if (window.matchMedia("(display-mode: standalone)").matches) return null; // already opened from the home screen

  async function add() {
    const p = waiting;
    waiting = null; // the browser lets each question be asked once
    setPrompt(null);
    await p?.prompt();
  }

  return (
    <section className="card settings" aria-labelledby="acct-install">
      <h2 className="card-title" id="acct-install">Add to your phone</h2>
      <p className="muted small">Open your calendar from your home screen, full screen like an app.</p>
      {prompt ? (
        <button type="button" className="btn btn-primary btn-auto" onClick={add}>Add OS Calendar</button>
      ) : (
        <>
          <p className="small"><strong>iPhone:</strong> in Safari, tap the Share button, then Add to Home Screen. You may need to log in once more in the app.</p>
          <p className="small"><strong>Android:</strong> in Chrome, tap the three dots, then Add to Home screen.</p>
        </>
      )}
    </section>
  );
}
