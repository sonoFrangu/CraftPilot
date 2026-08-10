# Multi-server: registro dei server e nuovo modello dati

Data: 2026-08-10 · Stato: approvato

## Problema

CraftPilot sa già configurare più server, ma li gestisce spostando fisicamente le cartelle: il server attivo vive in `minecraft-data/server/`, gli altri in `minecraft-data/instances/<id>/`, e cambiare istanza significa rinominare directory da gigabyte.

Ne derivano tre difetti:

1. **Rischio di perdita dati.** Se l'app termina fra la `rename` della cartella `server/` e quella di `craftpilot.json`, il mondo resta in uno stato incoerente e nessuno dei due server è utilizzabile.
2. **Lentezza.** Il cambio muove l'intero mondo, due volte (archivia l'attuale, ripristina il nuovo).
3. **Esperienza confusa.** Creare un server archivia automaticamente quello corrente, senza che l'utente lo abbia chiesto.

I backup, inoltre, finiscono tutti in `backups/` senza distinzione di provenienza: con più server non è più possibile sapere a quale mondo appartiene una copia.

## Ambito

Questo documento copre **solo** il modello dati multi-server e le operazioni sulla lista. Restano fuori, come sotto-progetti separati:

- la nuova interfaccia in stile CleanMyMac con sidebar staccata;
- il dominio `.sonofrangu` per gli indirizzi pubblici, che richiede un dominio registrato e un servizio hosted;
- la semplificazione generale delle funzioni comuni.

**Un solo server acceso alla volta** resta la regola: è una scelta esplicita, non un limite tecnico.

## Modello dati

```
minecraft-data/
  craftpilot.json              stato globale (solo puntatori)
  servers/
    <id>/
      craftpilot.json          configurazione del singolo server
      server/                  mondo, server.jar, plugins/, server.properties
  backups/<id>/backup-<data>/  backup separati per server
  deleted-servers/<id>-<data>/
  tools/playit/                condiviso fra i server
```

Stato globale:

```json
{
  "version": 1,
  "activeServerId": "survival-mh2k9f",
  "order": ["creative-mh3p1a", "survival-mh2k9f"],
  "favourites": ["survival-mh2k9f"]
}
```

L'id è il nome della cartella, nel formato già in uso (`<slug>-<base36>`). Rinominare un server cambia solo il campo `name` nella sua configurazione: cartella e id restano, quindi backup e riferimenti non si rompono.

Cambiare server attivo significa riscrivere `activeServerId`. Nessun dato di gioco si sposta mai, in nessuna operazione tranne l'importazione e la duplicazione.

## Confine fra i moduli

### `agent/servers.mjs` — il registro

Manipola cartelle e JSON. Non conosce Java, Minecraft o HTTP, quindi è verificabile con cartelle temporanee senza avviare nulla.

```
createRegistry({ root })  ->
  init()                        migra se necessario, crea servers/
  list()                        elenco ordinato, con preferiti
  active()                      { id, dir, serverDir, config } | null
  setActive(id)
  create(config)                cartella + configurazione, restituisce l'id
  duplicate(id, { includeWorld })
  rename(id, name)
  remove(id, { code, confirmation })
  importFrom(sourcePath, { name })
  setFavourite(id, value)
  reorder(ids)
  paths(id)                     { dir, serverDir, configFile, backupsDir }
```

### `agent/server.mjs` — HTTP e processo Minecraft

Conserva il livello HTTP, il ciclo di vita del processo Java, i download e i tunnel. La costante `SERVER_DIR` sparisce: le funzioni che ne avevano bisogno chiedono al registro il percorso del server attivo.

Il download del `.jar` resta qui: è una faccenda Minecraft, non di gestione cartelle.

## Operazioni

| Operazione | Comportamento |
| --- | --- |
| **Crea** | Crea sempre una cartella nuova. Non archivia più nulla di implicito. |
| **Duplica** | Copia la cartella con un id nuovo. `includeWorld: false` (predefinito) porta configurazione, plugin e `.jar` ma lascia il mondo vergine. Esclude sempre `session.lock`, `logs/` e le cache: copiarli fa credere a Minecraft che il mondo sia già aperto. |
| **Rinomina** | Cambia solo `name`. |
| **Importa** | Valida la cartella di origine (deve contenere `server.jar` oppure `world/level.dat`), la **copia** senza toccare l'originale, e deduce versione e software da `version_history.json` di Paper o da `server.properties`. Se non li deduce, li chiede. |
| **Elimina** | Doppia conferma invariata (codice `ELIMINA` più il nome esatto), spostamento in `deleted-servers/`. |
| **Preferiti / ordine** | Scrivono solo nello stato globale. |

### Regole con un server acceso

Bloccate, con un messaggio che nomina il server in esecuzione. Il blocco vale per **qualsiasi** server, non solo per quello acceso: la dashboard le presenta come non disponibili finché qualcosa gira, e un agent più permissivo renderebbe bugiarda l'interfaccia.

- cambiare server attivo;
- eliminare;
- duplicare — copiare un mondo mentre Minecraft ci scrive produce una copia corrotta.

Permesse, perché non toccano file di gioco: rinominare, preferiti, riordino, importare un server diverso.

## Migrazione

Eseguita da `init()` al primo avvio, quando `servers/` non esiste ma esistono `server/` o `instances/`.

```
server/           ->  servers/<id>/          (server attivo, id dedotto dal nome)
instances/<id>/   ->  servers/<id>/          (archiviati, id conservato)
craftpilot.json   ->  servers/<id>/craftpilot.json
                  +   nuovo craftpilot.json globale con activeServerId
```

Due proprietà non negoziabili:

- **Riprendibile.** Ogni server si sposta con una singola `rename`, atomica sullo stesso volume. Interrompendo l'app a metà, il riavvio successivo osserva cosa è già presente in `servers/` e prosegue, senza duplicare né perdere.
- **Non distruttiva.** La migrazione sposta soltanto. Le cartelle vecchie rimaste vuote si rimuovono solo a migrazione completata; nessun dato viene mai cancellato.

Su un'installazione nuova `init()` crea `servers/` vuota e l'app mostra il wizard.

## API

Forma invariata: `POST` con `{ id }` nel corpo, così il router resta la catena di `if` attuale.

| Metodo | Percorso | Note |
| --- | --- | --- |
| GET | `/api/servers` | elenco più `activeId` |
| POST | `/api/servers/create` | sostituisce `/api/servers/new` |
| POST | `/api/servers/switch` | invariato |
| POST | `/api/servers/duplicate` | `{ id, includeWorld }` |
| POST | `/api/servers/rename` | `{ id, name }` |
| POST | `/api/servers/favourite` | `{ id, value }` |
| POST | `/api/servers/reorder` | `{ ids }` |
| POST | `/api/servers/import` | `{ path, name }` |
| POST | `/api/server/delete` | invariato |

`/api/status` guadagna `activeServerId`; il resto della forma non cambia, quindi la dashboard continua a funzionare durante la transizione.

## Gestione errori

Il registro solleva errori con messaggi rivolti all'utente, che il livello HTTP restituisce come `400` con `{ error }` — il meccanismo già in uso.

- **Operazione bloccata da un server acceso** — il messaggio nomina il server (`«Survival» è acceso: arrestalo prima di eliminarlo`).
- **Importazione non valida** — spiega cosa mancava (`nella cartella non ho trovato né server.jar né world/level.dat`).
- **Id inesistente** — `server non trovato`, senza rivelare percorsi.
- **Spazio insufficiente in duplicazione/importazione** — l'errore del filesystem viene propagato con il contesto dell'operazione.
- **Ultimo server eliminato** — `active()` restituisce `null` e l'app torna al wizard, che è già il comportamento per l'installazione vuota.

Il registro non cancella mai dati per recuperare da un errore: in caso di fallimento a metà operazione lascia le cose dove sono e lo dice.

## Test

Unitari sul registro, con cartelle temporanee:

- creazione, elenco, ordinamento e preferiti;
- duplicazione con e senza mondo, incluse le esclusioni (`session.lock`, `logs/`);
- rinomina che non muove la cartella;
- eliminazione con doppia conferma corretta e sbagliata;
- importazione: cartella valida, cartella priva dei marcatori, deduzione della versione;
- `setActive` su id inesistente.

Migrazione:

- struttura vecchia completa (attivo più archiviati) verso quella nuova;
- **idempotenza**: due `init()` di fila producono lo stesso risultato;
- **ripresa**: migrazione interrotta a metà, completata al secondo `init()`;
- installazione nuova: nessuna migrazione, `servers/` creata.

Integrazione, sull'agent HTTP:

- i blocchi con server acceso restituiscono `400` con il messaggio giusto;
- `/api/status` espone `activeServerId`;
- gli 11 test esistenti continuano a passare invariati.
