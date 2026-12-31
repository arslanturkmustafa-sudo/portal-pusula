// The user runs this locally. Keys never go to stdout or command arguments.
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { generateVAPIDKeys } from "web-push";

if (process.argv.length !== 2) throw new Error("This command takes no arguments.");
const destination = new URL("../../.env.push.local", import.meta.url);
const keys = generateVAPIDKeys();
try {
  await writeFile(destination,
    `PUSH_NOTIFICATIONS_ENABLED=true\nVAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\nVAPID_SUBJECT=https://portal.muhendiskafasi.com.tr\n`,
    { encoding: "utf8", flag: "wx", mode: 0o600 });
  console.log(`Anahtarlar yalnız yerel dosyaya yazıldı: ${fileURLToPath(destination)}`);
  console.log("Dosyayı yalnız kendi güvenli oturumunuzda açın; değerleri Hostinger environment alanlarına girin. Sohbete göndermeyin.");
} catch (error) {
  if (error?.code === "EEXIST") throw new Error("Yerel anahtar dosyası zaten var; mevcut anahtarlar değiştirilmedi.");
  throw new Error("Yerel anahtar dosyası oluşturulamadı.");
}
