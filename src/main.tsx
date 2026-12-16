
  import { createRoot } from "react-dom/client";
  import App from "./app/App";
  import { Toaster } from "./app/components/ui/sonner";
  import "./styles/index.css";

  // Midtrans may append query parameters before the SPA hash. Return to Billing
  // without trusting any redirect parameter as proof of payment.
  const returnLocation = new URL(window.location.href);
  if (returnLocation.searchParams.get("midtrans_return") === "1") {
    const returnedOrder = returnLocation.searchParams.get("order_id");
    if (returnedOrder && /^SIPESA-(?:PRD|SBX)-TX-[0-9a-f-]{36}$/i.test(returnedOrder)) sessionStorage.setItem("sipesa_midtrans_return_order_id", returnedOrder);
    for (const key of ["midtrans_return", "order_id", "result", "status_code", "transaction_status", "merchant_id"]) returnLocation.searchParams.delete(key);
    returnLocation.hash = "#/billing";
    window.history.replaceState(null, "", returnLocation.toString());
  }

  createRoot(document.getElementById("root")!).render(
    <>
      <App />
      <Toaster position="bottom-right" richColors />
    </>
  );

