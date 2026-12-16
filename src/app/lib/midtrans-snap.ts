export type SnapResult = { order_id?: string; transaction_status?: string; payment_type?: string };
export type SnapCallbacks = {
  onSuccess: (result: SnapResult) => void;
  onPending: (result: SnapResult) => void;
  onError: (result: SnapResult) => void;
  onClose: () => void;
};

declare global {
  interface Window { snap?: { pay: (token: string, options: SnapCallbacks) => void } }
}

let loading: Promise<void> | null = null;

export function loadMidtransSnap(environment: "sandbox" | "production", clientKey: string): Promise<void> {
  const key = clientKey.trim();
  const validKey = environment === "production" ? /^Mid-client-\S+$/.test(key) : /^SB-Mid-client-\S+$/.test(key);
  if (!validKey) return Promise.reject(new Error("Client Key Midtrans tidak sesuai environment pembayaran."));
  const source = environment === "production" ? "https://app.midtrans.com/snap/snap.js" : "https://app.sandbox.midtrans.com/snap/snap.js";
  const existing = document.querySelector<HTMLScriptElement>('script[data-sipesa-snap="1"]');
  if (existing && (existing.src !== source || existing.dataset.clientKey !== key)) {
    existing.remove();
    window.snap = undefined;
    loading = null;
  }
  if (window.snap && document.querySelector(`script[data-sipesa-snap="1"]`)) return Promise.resolve();
  if (loading) return loading;
  loading = new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = source;
    script.async = true;
    script.dataset.sipesaSnap = "1";
    script.dataset.clientKey = key;
    script.setAttribute("data-client-key", key);
    script.onload = () => window.snap ? resolve() : reject(new Error("Snap.js tidak tersedia."));
    script.onerror = () => { script.remove(); reject(new Error("Snap.js gagal dimuat. Coba lagi.")); };
    document.head.appendChild(script);
  }).catch((error) => { loading = null; throw error; });
  return loading;
}
