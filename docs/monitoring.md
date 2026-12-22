# Monitoringaccount

De beheerder maakt onder **Gebruikers → Iemand uitnodigen** een uitnodiging met rol
**Monitoring (alleen lezen)**. Bevestig met het beheerderwachtwoord: de ontvanger kan
de handels- en leergegevens van de beheerder zien. Deel de eenmalige uitnodiging
alleen met iemand die deze informatie mag zien. Bestaande uitnodigingen en accounts
blijven handelsaccounts; maak voor monitoring een nieuwe uitnodiging.

Na registratie of inloggen opent automatisch het monitoringoverzicht met de huidige
modus/beurs van de beheerder, saldo, echte afgesloten trades, de AI-trader apart van
virtuele verkenner, gezondheid, signalen, trainer, modelversies/vooruittoets en relevante
risico- en leerinstellingen. De pagina ververst elke minuut of handmatig.
Zij start geen eigen bot. De beheerder kan het account direct uitschakelen of verwijderen
in Gebruikers; uitschakelen beëindigt bestaande sessies.

Beveiliging: alleen GET /api/monitoring, de eigen auth-status en POST /api/auth/logout
zijn voor een monitoring-sessie beschikbaar naast de openbare authenticatiepagina's.
Alle andere geauthenticeerde API-routes zijn standaard verboden, ook nieuwe routes.
Het snapshot bevat expliciet geselecteerde velden, geen API-sleutels, koppelcodes,
ruwe logs/foutmeldingen, private order-ID's of andere gebruikers. Het geeft inzicht
in de actieve handelsmodus, niet in de inactieve beurs of modus. De trainerstatus
wordt maximaal één keer per minuut opgehaald; geen model-refresh of training wordt
door het overzicht afgedwongen. Bij ontbrekende data is dat zichtbaar.

De normale gebruikersrol en bestaande handels- en trainerfunctionaliteit blijven intact.
