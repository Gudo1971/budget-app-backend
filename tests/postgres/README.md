# Geisoleerde PostgreSQL-testomgeving

Deze omgeving is uitsluitend voor lokale tests. De naam, gebruiker en het
wachtwoord in deze map zijn openbare, fictieve testwaarden; gebruik ze nergens
anders. Docker moet lokaal beschikbaar zijn.

Open een nieuwe PowerShell-terminal in de backendmap en start de database:

```powershell
docker compose --env-file .\tests\postgres\compose.env -f .\tests\postgres\docker-compose.yml -p budget-app-isolated-test up -d --wait
```

Compose gebruikt expliciet het lege `compose.env` en niet de bestaande `.env`.
De database is alleen op `127.0.0.1:55432` bereikbaar. Gegevens staan in een
tijdelijk Docker-bestandssysteem en verdwijnen als de container stopt.
De database bevat niet standaard applicatietabellen.

Stel in dezelfde terminal de afzonderlijke test-URL in en test de verbinding:

```powershell
$env:DATABASE_URL = 'postgresql://budget_test_user:budget_local_test_only@127.0.0.1:55432/budget_app_isolated_test'
node --test .\tests\postgres\guard.test.cjs .\tests\postgres\connection.test.cjs
```

`connectLocalTestDatabase()` in [test-db.cjs](./test-db.cjs) weigert elke
andere URL voordat een verbinding wordt gemaakt. Na het verbinden controleert
de helper de databasenaam, gebruiker, serverpoort en de specifieke
containerinstelling voordat de client beschikbaar komt. Gebruik deze helper
voor **iedere** verbinding in toekomstige integratietests; andere bestaande
tests en de productiecode gebruiken deze controle niet automatisch.

Voor toekomstige budgetintegratietests maakt
[budget-test-db.cjs](./budget-test-db.cjs) per testomgeving een afzonderlijk
schema met de benodigde tabellen. Alle verbindingen gebruiken de bovenstaande
controle en begrensde database-time-outs. De helper verwijdert bij het afsluiten
alleen het schema dat hij zelf heeft aangemaakt. Het schema wordt pas gemaakt
wanneer de helper wordt aangeroepen.

Deze controles voorkomen onbedoelde verbindingen met een andere database;
ze zijn geen beveiliging tegen een kwaadwillende lokale beheerder. Er wordt
geen `.env` geladen en er worden geen migraties of budgettests gestart.
Start `src\index.ts`, `db:init` of `db:seed` niet vanuit deze instructies:
die kunnen migraties uitvoeren of tabellen verwijderen.

Stop alleen deze testomgeving met:

```powershell
docker compose --env-file .\tests\postgres\compose.env -f .\tests\postgres\docker-compose.yml -p budget-app-isolated-test down
```
