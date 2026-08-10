# CraftPilot

CraftPilot è un'app desktop per creare e gestire server Minecraft Java self-hosted senza lavorare nel terminale.

## Scaricare l'app

Prendi il pacchetto per il tuo computer dalla [pagina delle release](https://github.com/sonoFrangu/CraftPilot/releases/latest) o dalla [landing](https://craftpilot-vercel-site.vercel.app/).

- **macOS** — `CraftPilot-<versione>-universal.dmg`, un unico file che gira nativo su Apple Silicon (M1/M2/M3/M4) e su Intel
- **Windows** — `CraftPilot-Setup-<versione>.exe` (installer) o `CraftPilot-<versione>-portable.exe`

> Il DMG è universale di proposito. I browser su Apple Silicon riportano ancora `Intel Mac OS X` nello user agent, quindi nessuna pagina web può scegliere in modo affidabile fra una build arm64 e una x64: l'unico modo per non servire mai il file sbagliato è non avere due file.

### Primo avvio

Le build sono firmate ad-hoc, non con un certificato Apple a pagamento, quindi il sistema chiede conferma al primo avvio. Succede **una volta sola**.

**macOS** — trascina CraftPilot in Applicazioni e aprilo:

1. compare *"Apple non può verificare che CraftPilot non contenga malware"* → premi **Fine**;
2. apri **Impostazioni di Sistema → Privacy e sicurezza**, scorri in fondo e premi **Apri comunque**;
3. conferma con Touch ID o password.

Il pulsante **Apri comunque** compare in Impostazioni **solo dopo** che hai provato ad aprire l'app almeno una volta: se ci vai prima, non troverai nulla.

In alternativa, da terminale:

```bash
xattr -dr com.apple.quarantine /Applications/CraftPilot.app
```

**Windows** — nella schermata SmartScreen scegli **Ulteriori informazioni → Esegui comunque**.

### Requisiti

- **Java 21+** per eseguire il server Minecraft ([Adoptium](https://adoptium.net/)). CraftPilot lo cerca da solo nelle posizioni usate dagli installer, quindi non serve configurare il `PATH`.
- Connessione internet al primo download del server.
- Accettazione della EULA di Minecraft durante il setup.

Node.js **non** serve per usare l'app: serve solo per svilupparla.

## Come funziona

L'app è un unico processo Electron:

- `electron/main.cjs` crea la finestra e avvia l'agent **nello stesso processo**;
- `agent/server.mjs` espone l'API su `127.0.0.1` (porta libera scelta all'avvio) e serve la dashboard compilata, quindi UI e API condividono un'origine e l'API rifiuta chiamate da altre origini;
- gli aggiornamenti arrivano in push su `/api/events` (SSE): uno snapshot alla connessione, un frame di stato leggero ogni 2s e le righe di console nel momento in cui Minecraft le scrive. Il timer gira solo se qualcuno è in ascolto;
- `src/` è la dashboard React, compilata da Vite in `dist/`.

Il pacchetto distribuito contiene solo `dist/`, `agent/` ed `electron/`: **nessun `node_modules`, nessun binario nativo**. Per questo lo stesso codice si comporta allo stesso modo su macOS e su Windows.

## Dove finiscono i dati

Tutto resta nella cartella dati dell'app (menu **File → Apri cartella dati**):

- `minecraft-data/servers/<id>/server/` — mondo, configurazioni e JAR di un server;
- `minecraft-data/servers/<id>/craftpilot.json` — la sua configurazione;
- `minecraft-data/backups/<id>/` — le copie di quel server;
- `minecraft-data/deleted-servers/` — server eliminati, recuperabili;
- `minecraft-data/craftpilot.json` — quale server è selezionato, ordine e preferiti.

Alla prima apertura della 1.0 la struttura precedente viene migrata da sola: i server si spostano con una singola operazione atomica, la migrazione riprende da dove era rimasta se viene interrotta, e nessun dato viene mai cancellato.

## Funzioni

- download automatico delle versioni Vanilla e delle build stabili Paper;
- configurazione guidata di memoria, porta, modalità e whitelist;
- avvio, arresto e riavvio del processo Java, con console live e comandi rapidi;
- giocatori con skin, stato online, operatore, whitelist, kick e ban;
- vita, fame e inventario dei giocatori online;
- indirizzo LAN, rilevamento IP pubblico e guida al dominio personalizzato;
- tunnel Playit, Tailscale Funnel o Cloudflare TCP per pubblicare la porta Minecraft;
- marketplace plugin Paper basato su Hangar, con installazione e disabilitazione reversibile;
- editor MOTD con anteprima live e icona del server sostituibile;
- backup locali di mondo e configurazioni;
- console in tempo reale, registro dell'app da **Aiuto → Apri registro** e schermata di errore leggibile se la dashboard va in crash;
- più server, ognuno nella propria cartella: crea, duplica (con o senza il mondo), rinomina, importa una cartella esistente, riordina, segna i preferiti ed elimina con doppia conferma. Un solo server acceso alla volta.

## Indirizzo personalizzato

Minecraft non crea un IP personalizzato. CraftPilot lascia `server-ip` vuoto (l'impostazione corretta per ascoltare su tutte le interfacce), mostra IP locale e pubblico e genera i passaggi per:

1. inoltrare la porta nel router;
2. creare un record DNS `A` verso l'IP pubblico;
3. condividere il dominio scelto.

Se usi una porta diversa da `25565`, condividila insieme all'indirizzo oppure configura un record `SRV`.

Per una rete mondiale senza port forwarding apri **Rete e indirizzo**, seleziona `playit.gg` e premi **Rendi pubblico**. Solo la porta Minecraft viene esposta: la dashboard resta locale.

## Sviluppo

```bash
npm install
npm run dev
```

`npm run dev` avvia Vite e apre Electron sulla dashboard con hot reload; le chiamate `/api` vengono inoltrate all'agent.

| Comando | Cosa fa |
| --- | --- |
| `npm run dev` | Vite + Electron in sviluppo |
| `npm run build` | compila la dashboard in `dist/` |
| `npm start` | compila e apre l'app come in produzione |
| `npm test` | compila ed esegue i test dell'agent |
| `npm run lint` / `npm run typecheck` | controlli statici |
| `npm run dist:mac` / `dist:win` / `dist:linux` | crea i pacchetti in `release/` |

### Nota per macOS

Non compilare i pacchetti dentro una cartella sincronizzata con iCloud (Scrivania o Documenti con "Cartelle Scrivania e Documenti" attivo). Il file provider riapplica `com.apple.FinderInfo` sui bundle e `codesign` li rifiuta con *"resource fork, Finder information, or similar detritus not allowed"*.

## Pubblicare una release

Le build si fanno **una per piattaforma sulla propria macchina**. Compilare Windows da macOS produce un pacchetto che si apre e resta vuoto.

Il workflow [`.github/workflows/release.yml`](.github/workflows/release.yml) lo garantisce: esegue lint, typecheck e test, poi compila su `macos-latest` e `windows-latest`, verifica la firma macOS e allega gli artefatti alla release.

```bash
npm version minor
git push --follow-tags
```

Gli asset hanno nomi stabili (`CraftPilot-Setup-<versione>.exe`, `CraftPilot-<versione>-universal.dmg`) e la landing li risolve dall'API GitHub, quindi i link di download non vanno aggiornati a ogni versione.

## Licenza

MIT.
