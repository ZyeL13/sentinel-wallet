
import { KoiosProvider } from "@meshsdk/core";
import { submitTxWithRetry } from "@sentinel-wallet/sdk";
const provider = new KoiosProvider("preprod");
const signed = process.argv[2];
try {
  const hash = await submitTxWithRetry(provider, signed);
  console.log("SUBMITTED " + hash);
  process.exit(0);
} catch (e) {
  console.log("SUBMIT-FAILED " + String(e.message || e).slice(0, 300));
  process.exit(2);
}
