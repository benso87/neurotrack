# neurotrack
Webapp for tracking neurological symptoms


Entries are stored only in the browser (localStorage). Weather comes from Open-Meteo, which receives an approximate location and dates, never symptoms or notes.

The Import/export tab saves everything as a JSON backup or a CSV spreadsheet, and reads either one back in. Imports only add entries; ones already in the app are skipped.

No build step: run `python3 -m http.server 4173` and open http://localhost:4173. GitHub Pages serves `main` at https://neurotrack.grntbnsn.com.
