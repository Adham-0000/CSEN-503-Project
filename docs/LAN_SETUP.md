# Local Wi-Fi / LAN Setup Guide (Member 3)

How to get every phone talking to the laptop server for the demo.

## 1. Start the server (laptop)
```bash
npm install      # first time only
npm start
```
The terminal prints the addresses, for example:
```
Local URL: http://localhost:4000
LAN URL:   http://192.168.1.23:4000
```
The server listens on `0.0.0.0` (all network interfaces), so other devices can reach it.
`localhost` would only work on the laptop itself.

## 2. Connect the phones
1. Put the laptop and **all phones on the same Wi-Fi**.
2. On each phone open `http://<LAN URL from the terminal>/chat.html`
   (e.g. `http://192.168.1.23:4000/chat.html`).
3. Pick a username (different on every phone), choose a protocol, tap **Join chat**.
4. Start a chat by typing another phone's username, or tap a name under "Online now".

The older protocol lab is still at `http://<ip>:4000/` (Member 2).

## 3. Windows firewall (most common reason phones cannot connect)
- On the first `npm start`, Windows asks to allow Node.js: tick **Private networks** and Allow.
- If you missed it: Windows Security > Firewall > *Allow an app* > allow **Node.js JavaScript Runtime** on Private.
- Or run once in an Administrator PowerShell:
  `New-NetFirewallRule -DisplayName "CSEN503 Chat" -Direction Inbound -Protocol TCP -LocalPort 4000 -Action Allow`
- Make sure the Wi-Fi is marked **Private**, not Public.

## 4. Find the laptop IP manually
- Windows: `ipconfig` > "IPv4 Address" of the Wi-Fi adapter
- Mac: `ipconfig getifaddr en0`

## 5. Troubleshooting
| Problem | Fix |
| --- | --- |
| Phone page never loads | Same Wi-Fi? Firewall rule? Correct IP/port? Try `http://<ip>:4000/metrics` first |
| Works on laptop, not on phones | Firewall (section 3) |
| University Wi-Fi blocks it ("client isolation") | Use a **phone hotspot** or the laptop's mobile hotspot; connect everyone to it and use the new IP |
| IP changed | Restart server and read the new LAN URL; the IP changes when the network changes |
| Status stays "Connecting..." | Server stopped, or phone left the Wi-Fi |
| Wrong port | `$env:PORT=5000; npm start` (PowerShell) |

## 6. Demo-day checklist
- [ ] Test on the **same network you will use in the demo** beforehand (the lab Wi-Fi may differ from home).
- [ ] Hotspot ready as a backup. Some hotspots block phones from reaching each other (client isolation): check that every phone can open the page.
- [ ] **Every phone: set screen timeout (auto-lock) to 10 minutes.** A locked phone can drop its connection and make a working feature look broken.
- [ ] Laptop plugged in, sleep disabled, firewall rule added.
- [ ] Every phone opened the page once and shows **Connected**.
- [ ] `http://<ip>:4000/metrics` open on the laptop for the live statistics.
- [ ] Do one full test run with the same laptop, phones and hotspot before the evaluation: connect, chat, airplane-mode reconnect, special characters.
