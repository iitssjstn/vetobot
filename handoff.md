# Handoff vetobot

## Goal

De eigenaar wil een AI-trader die hij kan vertrouwen:
"Ik wil gewoon een AI trader hebben die ik kan vertrouwen dat hij uit eindelijk winst kan maken, ik weet van de kans dat hij ook verlies kan maken maar dat hij dat zodanig het verlies kan limieteren door de juiste trades te maken".

Laatste opdrachten (25–26 november 2026):
- Audit leren/promotie/stops/live-veiligheid (PR #4–#7, gemerged).
- Bulk live zetten van recepten + homepage-waarschuwing als niets live staat (PR #10, gemerged). Bij een gezakte eis blijft de toestemming **ingetrokken** (keuze eigenaar: "Intrekken (zoals nu)").
- "Live Trading Reliability & Failure Alerts Audit": gezondheidsbewaking tegen stille uitval + bugcontrole van de hele repo (PR #11, gemerged).
- AI-trader deed een dag niets: oorzaak gevonden en gefixt (PR #12–#14, gemerged).
- Opschonen (PR #16–#18, gemerged): klassieke strategie + AI-team verwijderd (keuze eigenaar; strategieën/bandit, strategie volgen en verkenner bewust behouden), dashboard in 4 groepen met tabs, CI-build-race opgelost.
- Koopdrempel van de AI-trader zelf bijstellen (PR #20, gemerged).
- Live nooit kopen onder het verkoopbare minimum (PR #22) en meeschuivende winstgrens bij uitschieters (PR #23), gemerged.
- "Leert hij echt?" (PR #25), getypte waarden blijven staan + geen naam-autofill (PR #26), Bybit naast Bitvavo in drie fasen (PR #27 paper, #28 live op eigen risico, #29 leerserver per beurs), allemaal gemerged.

De eigenaar handelt live (op eigen risico, met eigen inzet). Eerste echte trade via Bitvavo is gelukt (+€ 0,17).

## Werkafspraken (bindend)

- **Alleen via PR's.** "we zouden met PR's gaan werken niet meer direct naar de main pushen". Werkbranch `claude/fervent-bohr-ezx52v` (of een eigen branch per onderwerp, bijv. `claude/audit-...`), PR naar `main`. **Nooit zelf mergen**; wachten op expliciete goedkeuring van de eigenaar. De skill `/hervat` zegt nog "direct op `main`": deze afspraak gaat voor.
- Splits grote wijzigingen in losse, overzichtelijke PR's. PR-tekst met: probleem, risico's, oplossing, gewijzigde bestanden, tests, testresultaten, resterende risico's.
- Geen live trading activeren, geen echte trades in tests (alleen mocks/nep-exchanges).
- Nergens een sessielink (repo, commits, PR's). Commits eindigen alleen met `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. `[skip ci]` als alleen `.md` verandert, en dan bij samenvoegen "Create a merge commit" adviseren (squash neemt `[skip ci]` mee).
- Bij gebruik van meerdere agents: elk een eigen werkgebied (bestanden), eigen worktree/branch; hoofdagent controleert, draait alle tests (ook alle branches samen) en maakt de PR's.

## Staat van de code

- `main` = `0d2df8b` "Merge pull request #45 from iitssjstn/claude/promote-no-test" (bevat PR #4 t/m #45).
- GitHub: de MCP-GitHub-tools zijn niet meer beschikbaar; PR's maken/mergen gaat met `gh api` (REST), bv. `gh api repos/iitssjstn/vetobot/pulls -f title=… -f head=… -f base=main -F body=@bestand` en `gh api -X PUT repos/iitssjstn/vetobot/pulls/N/merge -f merge_method=merge`.
- CI draait `npm test` en **alle** Python-tests; images worden alleen gebouwd bij een push naar `main`. Sinds PR #18 stopt een nieuwere build een oudere (`concurrency`), anders kon een oude build `latest` overschrijven.
- De eigenaar werkt zelf bij na elke merge (thuisserver; VPS als `trainer/` veranderde). Hij handelt live op Bitvavo; Bybit EU alleen paper. Na elke update van de bot zet hij de recepten opnieuw live (Trainer → Live, bulkknop).
- Tests op `main`: `npm test` 412/412; `cd trainer && python -m unittest discover -p "test*.py"` 172 OK.
- Nieuwe cloud-container: `node_modules` en `scikit-learn` ontbreken soms. Er is geen `package-lock.json`, dus `npm install --no-save` (niet `npm ci`) en `pip install scikit-learn` voordat je tests draait.
- Eigenaar werkt via Termius (mobiel) op de thuisserver (`/opt/media-stack`). Claude Code draait daar niet (CPU zonder AVX: "Illegal instruction").

## Active files

- `src/bot.js`: koop-flow, `#liveChecks` (saldo, stop-ronde, saldocontrole vóór de coins), `buyBlockReasons`/`safetyStatus().buyBlock`, exchange-stop (`#placeExchangeStop`, `#onStopState`, `stopFill`), dagboek-hooks, eigen risico, eigen inzet.
- `src/safety.js`: exchange-stop-prijs, saldovergelijking, statussen.
- `src/exchange.js`: `LiveBroker` (operatorId, fees in costEur, `placeStop`/`cancelStop`/`fetchStop`/`findStop`, minimum € 5), `isOrderRefusal`.
- `src/journal.js`: beslissingsdagboek `learning.db` (labels pas na gesloten candles), `labeledRejections`.
- `src/agents.js`: `onlineCorrection` (verschil per trade begrensd op 10 pp), `sizeStake`, `activeAgent`.
- `trainer/stats.py`: t-kwantiel exact (Newton op onvolledige bèta), Welch, `effective_trades` (overlappende eindtests niet dubbel tellen).
- `trainer/probation.py`, `trainer/registry.py`: proefperiode, modelregister, snapshots.
- `trainer/server.py`: `promotion_gate`/`stat_test`, `_finish_round`, `_rollback_target`, `_restore_version`, `add_agent_trades` (onder `publish_lock`), `/registry`.
- `trainer/agent.py`: `_time_split` (splitsing op kalendertijd, embargo), `learn_entry` (NaN/inf overslaan).
- `public/index.html`: Learning (grafiek praktijk vs verwachting, proefstatus), Posities → Live-veiligheid (incl. buyBlock), Trainer → Live.
- `src/health.js` (nieuw): gezondheid uit tijdstempels (gezond/probleem/kritiek/gepauzeerd/gestopt), meldingen met dedupe/escalatie/"Opgelost". `src/runstate.js`: onverwachte herstart herkennen. `manager.checkHealth` (elke 30 s, herstart planner), `/healthz` 503 bij hangende ronde, dashboardblok Gezondheid.
- `src/bot.js` `agentHourlyLog`: elk uur "AI-trader afgelopen 60 min: …" in activiteitenlog en containerlog. `#agentSignal`: handelt het gekozen recept de coin niet, dan een ander toegestaan recept dat dat wel doet.
- Tests: `test/health.test.js`, `test/review-health.test.js`, `test/live-safety.test.js`, `test/learning-data.test.js`, `test/regression*.test.js`, `trainer/test_learning_data.py`, `trainer/test_regression.py`, nieuwe Audit-klassen in `trainer/test_trainer.py`.

## Veranderingen gemaakt (deze chat, samengevat)

1. Live op eigen risico, extra recepten, eigen inzet door de AI-trader, live recepten vallen niet meer weg, operatorId-fix (alle live orders faalden), fees in live, web-app-manifest.
2. Leersysteem: beslissingsdagboek, modelversies met poortwachter, Learning-pagina, proefperiode met automatisch terugvallen, statistische promotietoets, volatiliteit, stop-loss bij Bitvavo, saldocontrole.
3. Audit (PR #4–#7), 12 bevestigde bugs gerepareerd, elk met een eerst falende test:
   - live: stop deels uitgevoerd, dubbele stop na time-out, controles pas ná aankopen (nu buyBlock: bij twijfel geen nieuwe aankopen; bewaken/verkopen nooit geblokkeerd);
   - leerdata: lek via coins met kortere geschiedenis, NaN/inf liet training crashen, label afhankelijk van rekenmoment, uitschieter in de bijsturing;
   - statistiek: herhaalde rondes telden als nieuwe trades (±26% onterechte promoties → 0,3–7%), t-kwantiel te klein, terugzetten naar een gezakt model, race feedback/terugzetten;
   - CI draaide niet alle Python-tests.

4. Gezondheidsbewaking (PR #11): zes oorzaken van stille uitval opgelost (hangende ronde legde ook de positiebewaking stil, fouten alleen in de console, geen crash-afhandeling, Discord-fouten onzichtbaar, `/healthz` altijd ok). Daarna bugcontrole van de hele repo met 4 agents: 14 bugs gefixt, o.a. deels uitgevoerde stop/verkoop kwijt, hele positie dicht bij half gevulde verkoop, state pas aan het eind opgeslagen, dubbele verkoop na verbindingsfout bij limietorders, vals alarm "niet bewaakt", leerserver-race in koersopslag en NaN in trades.
5. AI-trader kocht een dag niets (PR #14): met de fase onbekend of weinig bewijs koos de Strategy Agent het hoofdrecept; handelde dat de coin niet, dan stopte het ("coin niet gekozen" 52×). Andere live gezette recepten werden alleen geprobeerd als het gekozen recept zelf niet live mocht. Nu: ander toegestaan recept dat de coin handelt. Daarna dekt hij alle 12 coins (~170 candles/uur); dat hij in rustige markt niets koopt is de drempel (+0,50%, hoogste live verwachting ±0,3%), geen fout (kenmerken bot = leerserver, geen micro-features in het AI-trader-model).

6. Opschonen (PR #16–#17):
   - Weg: `src/strategy.js` (`evaluate`), klassiek koopsignaal (EMA/RSI/BTC-filter/maxChase/lopende candle), `#modelProbability`/`mlMinProb`/`mlSkipBadRegime`, EMA-verkoop `#signalExit`, AI-team (`askTeamChain`, `TEAM_ROLES`, `ai.mode`), 15 strategie-instellingen, kant-en-klare-strategieën-paneel, tab "AI-team" in AI-chat. Oude `settings.json` laadt (velden vallen weg).
   - Marktbeeld nu uit `marketIndicators()` (EMA 12/26, RSI 14, ATR/ADX 14). AI-controleur gebruikt vaste grenzen "normaal" (staat bij de eigenaar uit).
   - AI-trader én strategieën uit = niets kopen, rode melding op de homepage.
   - Dashboard: menu Overzicht / Handel / AI-trader & leren / Systeem. Trainer-tabs: AI-trader, Wordt hij beter?, Leerserver, Strategieën. Instellingen-tabs: Handel & risico, AI-trader & AI, Coins, Meldingen, Trainer-koppeling, API-keys & account. Deep links openen de juiste tab; pagina en tab worden onthouden.
7. Koopdrempel (PR #20): de leerserver kiest per recept een drempel (bijv. +0,50%, +1,20%); er was geen instelling. Nu `strategy.agentThrAdjust` (−1…+1 %-punt, standaard 0) bij Instellingen → AI-trader & AI; `bot.agentThreshold(agent)` = max(0, recept + bijstelling), overal gebruikt (koop, sizing, verkenner, whyNot, dagboek, plan); AI-chat toont "(recept +0,50%, door jou −0,20)".
8. Live-instellingen eigenaar: koopdrempel-bijstelling −0,30 (bevestigd: hij koopt), laat het voorlopig zo; Limietorders op "Alleen winst nemen (kopen direct)", omdat limiet-kopen na een dip vaak niet gevuld werden.
9. Verkoopbaar minimum (PR #22): Bitvavo weigert orders onder € 5 (errorCode 212). Een halve inzet (Risk Agent) of de kleinste start gaf posities van ~€ 5 die na een kleine daling niet meer te verkopen waren (en geen stop bij Bitvavo kregen). Nu `sellableStake(noodstop%)` = € 5 × 1,03 / (1 − stop) als ondergrens voor live kopen (€ 5,73 bij 10%); `belowMinimum(err)` geeft bij een geweigerde verkoop een duidelijke fout + één Discord-melding per positie (`pos.belowMinNotified`), positie blijft bewaakt.
10. Uitschieter-winstgrens (PR #23, keuzes eigenaar): vanaf +3% topwinst `pos.pump`; niveau = min(instap × (1 + 0,70 × topwinst), top × 0,99), nooit omlaag; verkoop met market order (ook in `watchPositions`); model (`#agentExit`) verkoopt dan niet; live schuift de Bitvavo-stop mee (`#raisePumpStop`, ≥ 0,3% hoger, hooguit eens per 60 s, via `#releaseExchangeStop` + `#placeExchangeStop`). Instellingen `pumpTriggerPct` 3 (0 = uit), `pumpGivebackPct` 30, `pumpMinGapPct` 1 (Handel & risico). Alleen AI-trader-posities, niet de verkenner. Code in `src/safety.js` (`pumpRawLevel`, `pumpLevel`, `exchangeStopPrice` = max(noodstop, winstgrens)) en `test/pump.test.js`. Rest-risico: heel kort geen stop tijdens het vervangen; een afgegane winst-stop heet nog "Stop-loss bij Bitvavo".

11. "Leert hij echt?" (PR #25): `src/learncheck.js` (zes checks: leerserver traint, leerstof komt aan, versies aantoonbaar beter, praktijk haalt belofte, resultaat beter 30 vs 30 d, voorspelling scherper; toetsen 95% via `src/stats.js`), `GET /api/learncheck`, leerserver `GET /learnstats` (`trainer/learnstats.py`). Blok bovenaan Learning + regel op Dashboard. Meldingsoort `learning` (alleen admin): ❌ één keer per overgang, weekoverzicht maandag; toestand in `settings.json` (`learnCheck`).
12. Invulvelden (PR #26): `KEEP_INPUTS` in `public/index.html` behoudt zelf getypte waarden + focus in blokken die elke check opnieuw renderen (`ag-live`, `ag-body`, `ln-history`, `dash-summary`, `coin-list`). Bevestigings-wachtwoorden en geheime velden zijn tekstvelden met `-webkit-text-security` (geen inlog-autofill); echte inlog-/wachtwoordvelden blijven `type=password`.
13. Bybit (PR #27–#29), keuze eigenaar: handelen in USDT-paren, alles tonen in euro.
   - `src/venue.js`: `VENUES`, `toVenuePair`/`toBasePair`, `liveAllowedOnVenue`, `QuoteRate` (USDT/EUR). Instelling `settings.exchange` (standaard bitvavo), coins per beurs (`venuePairs`), eigen bestanden per beurs (`state-*-bybit.json`, `bandit-bybit.json`, `learning-bybit.db`). Wisselen alleen zonder open posities.
   - Live op Bybit alleen op eigen risico: `settings.venueLive.bybit` (EIGEN RISICO + verliesgrens + wachtwoord); verliesgrens bereikt → geen nieuwe aankopen, melding, terug naar paper als posities dicht zijn.
   - `src/bybit-broker.js` (ccxt 4.5.92): market-koop op kosten, stops als spot TP/SL (`orderFilter: 'tpslOrder'`, reserveert coins), uitvoering via status/orderLinkId; bij twijfel nooit zelf verkopen. Minimums per markt (`sellableStake(stop, minEur)`, `belowMinimum` met retCodes 170136/170140). Saldo/saldocontrole in USDT.
   - Leerserver: Bybit-trades apart (`agent_trades-bybit.json`), livecheck/kosten/kalibratie per beurs, Bybit-candles (`trainer/venues.py`, `candles-bybit/`), `trainer/venue_eval.py` speelt actieve recepten na op Bybit (`venueStats.bybit`). Bot: `venueCostShift` op Bybit. Bitvavo-uitkomsten aantoonbaar identiek.
   - NIET getest met een echt Bybit-account: TP/SL-statusverloop, foutcodes, minimums, fees, kline-antwoord. Eigenaar heeft Bybit live nog niet aangezet.

14. Na PR #29 (allemaal gemerged):
   - #31 wisselen van beurs tijdens een lopende check gaf X/EUR-fouten op Bybit (`switchVenue` wacht op de check).
   - #32/#33 Bybit-website kiezen (`settings.bybitHost`: bybit.com/eu/nl; keys van Bybit EU werken alleen op api.bybit.eu). Bybit EU/NL heeft geen USDT (MiCA): daar USDC-paren (`quoteFor(venue, host)`); coins die er niet zijn worden overgeslagen.
   - #34 "Bitvavo ↔ Bybit"-vergelijking (`src/venuecompare.js`, Learning). Uitkomst live: Bybit EU is een dunne markt (±1% van het Bitvavo-volume), correlatie 5m ±0,7–0,8, kenmerken verschoven → ❌ voor alle coins. Advies aan eigenaar: live alleen Bitvavo. #39: blok standaard ingeklapt.
   - #35 instelling "Live kleiner kopen dan je eigen inzet" (`agentLiveSmallStart`): uit = nooit onder eigen inzet, ook geen halve inzet van de Risk Agent.
   - #36 "Mijn stop-loss ook voor de AI-trader" (`risk.agentOwnStop`, standaard aan): strakste van eigen stop-loss en noodstop (`planStopPct` in safety.js), ook de stop bij de beurs schuift mee.
   - #37 pauze na verliezen op rij instelbaar (`agentLossStreak` 0 = nooit, `agentPauseHours`).
   - #38 limietorder onbekend (Bitvavo errorCode 240) → stand uit `fetchMyTrades`; netjes afsluiten (`manager.shutdown`, wacht max `SHUTDOWN_WAIT_MS` 8 s op lopende orders, geen nieuwe aankopen).
   - #40 leerserver: gepromote/actieve versies altijd in `/registry` (vielen weg na 200 sessies → "Nog geen gepromote modelversies").
   - #41 vrij saldo niet dubbel na een afgegane stop bij de beurs.
15. Stand live (begin december): ±€ 47,72, resultaat −€ 3,05, winrate 32%. Eigenaar testte met koopdrempel −1,00 en stop-loss 2,5%, daglimiet uit, 10 open trades à € 10. Advies gegeven: drempel 0, eigen stop uit of ruimer, daglimiet aan, max 3–4 trades, of terug naar paper tot "Leert hij echt?" positief is. Verwachting per trade (+0,1–0,3%) is klein t.o.v. Bitvavo-fees (±0,5% rondreis).
16. Promotie is erg streng (95% met correctie voor ±50 geteste recepten); er komt zelden een nieuw model. Voorstel (nog niet gedaan): langere eindtest en/of iets soepeler (90%); eerst een week kijken na #40.

17. Na PR #41 (allemaal gemerged):
   - #43 portefeuille (live) = `liveBalance.eurTotal` + posities; bij kopen/verkopen werd alleen `eurFree` bijgewerkt, waardoor aankopen dubbel telden tot de volgende saldo-ophaling. Nu ook `eurTotal`.
   - #44 Coins: "Alle coins met genoeg volume" (`settings.coins`, standaard € 100.000 dagvolume, `src/universe.js`; één `fetchTickers` per uur gedeeld; candles alleen bij een nieuwe gesloten candle, budget 400 verzoeken/min, gemeten ± 84/min gemiddeld bij 300 coins). Leerserver: `agent.coinPool: 'volume'`, max `agent.maxCoins` 60 per ronde.
   - #45 promotie: kon `stat_test` niet (actief model zonder spreiding per eindtest), dan was een hogere status genoeg, ook met veel lagere score (v3920: 4,25 tegen 31,90). Nu ook dan een duidelijk hogere score nodig. "Leert hij echt?" check 3 toonde terecht ❌; v3920 blijft tot de proef hem terugzet of de eigenaar een eerdere versie kiest.
18. Eigenaar: BTC zakte ±17% (begin december), vandaar veel verlies; koopdrempel-bijstelling op 0 gezet. Voorgesteld maar niet gebouwd: crashrem (niet kopen als BTC > X% daalt in 24 u / Y% in 1 u).

## Failed attempts

- Limietorders "niet gevuld" was eigenlijk ccxt die zonder operatorId elke order weigerde (opgelost).
- Agents die gestopt worden zonder commits verliezen hun worktree; bij hervatten maken ze een nieuwe vanaf origin/main (werkt).
- Rebasen van een branch met merge-commits speelt conflicten opnieuw af: niet rebasen als `main` al in de branch zit.
- Dashboard-screenshots: niet via `file://`; serveer `public/` met een kleine HTTP-server en vang `/api/**` af.
- Force-push (ook na `--amend` op een eigen branch) wordt door de auto-mode geblokkeerd: een commit met per ongeluk `[skip ci]` laten staan en "Create a merge commit" adviseren.
- Agents kunnen stoppen op de 5-uurslimiet van het account; na de reset met SendMessage hervatten (werk blijft in de worktree).
- Twee merges kort na elkaar: de oudere build was later klaar en overschreef `latest` (opgelost met PR #18; zo nodig de nieuwste run opnieuw starten).
- Containerlogs zijn weg na een update (container opnieuw aangemaakt); daarom de uurlijkse AI-trader-regel. Diagnose stille AI-trader: Trainer → "Wordt hij beter?" → "Waarom koopt de AI-trader (niet)?" (alleen in geheugen, begint na herstart opnieuw).

## Specific next steps

1. Bijwerken (alleen na merge, eigenaar doet het zelf):
   - VPS: `docker compose pull vetobot-trainer && docker compose up -d vetobot-trainer` (alleen als `trainer/` veranderde)
   - Thuisserver: `cd /opt/media-stack && docker compose pull vetobot && docker compose up -d vetobot`
2. Open voorstellen (alleen op verzoek): crashrem (punt 18); bij "aankoop onzeker" de gevonden coins automatisch als positie overnemen (zoals ICNT 30-11: 33,85 ICNT zonder positie); promotie-lat bijstellen (zie punt 16); analyse van het live verlies per verkoopreden (commando in de chat gegeven, uitvoer nog niet ontvangen).
3. Bybit live (als de eigenaar het ooit aanzet): bij de eerste aankoop/verkoop screenshots laten sturen en controleren of de TP/SL-order bij Bybit staat en de uitvoering goed herkend wordt.
4. Live volgen: `docker logs -t --since 2h vetobot 2>&1 | grep "AI-trader afgelopen"`; AI-chat "ik gebruik recept …, dat deze coin wel handelt" = PR #14 werkt. Bij de eerstvolgende aankoop: Posities → Live-veiligheid "actief bij Bitvavo".
5. Niet-gefixte vondsten uit de bugcontrole (alleen op verzoek, elk eigen PR): limiet-verkoop als `createOrder` zelf een time-out geeft (dan market van alles); maker-fee niet ingecalculeerd bij limiet-koop met bijna het hele saldo; `#fillOf` met lege `average`/`price` geeft NaN-fee; `#agentExit` geeft `true` bij BUSY; `posMaxPct` in training neemt instapcandle mee (bot niet); `config.json` lezen-aanpassen-schrijven zonder lock; procesbrede foutmeldingen gaan naar alle gebruikers; `uncleanRestart` blijft voor het hele proces gezet; `manager.stop` wacht niet op een lopende tick.
6. Resterende risico's uit de audit, alleen op verzoek, elk als eigen PR:
   - verkoop met verloren antwoord pas zichtbaar bij de volgende saldocontrole (orders opzoeken);
   - correlatie binnen één eindtest: trade-rendementen met tijd bewaren, dan clusteren per dag of block-bootstrap;
   - proefperiode zakt ook bij een goed model in ±11–19% (overwegen: 0,95 of vergelijken met 0);
   - na de afkoeling een nieuwe eindtestperiode eisen voordat een gezakt recept terug mag;
   - `add_agent_trades`: NaN/inf niet opslaan en dubbele feedback ontdubbelen;
   - `agent_extra`: echte trades ook op recept filteren;
   - `#settleJournal`: slippage twee keer rekenen (labels 0,1 pp te optimistisch);
   - `cleanup_files` onder `publish_lock`; terugzetten atomair over bestanden heen.
7. Bekende, bewuste eigenschappen (geen bug): in live kost een aankoop inzet + fee; de Risk Agent halveert de inzet zonder plan per marktfase (nooit onder € 5); met de kleinste live-start (€ 5) geen stop bij Bitvavo (onder het minimum).
