# DARADOR IA 2.0 — IDENTITY SHADOW INTEGRATION
## Reporte de Ejecución Real en Paralelo sobre Datos Vivos de StatsHub (`2026-12-06` / `2026-12-07`)

**Fecha de ejecución:** 2026-12-06 (UTC `2026-12-06T03:06Z`)  
**Commit base:** `ab1e6bd` (Fase B) · **Rama:** `main`  
**Modo:** `SHADOW_PARALLEL_READ_ONLY` (`engine/experimental/identity/` exclusivamente)  
**Producción:** **SIN CAMBIOS** (`0` archivos productivos modificados)  
**Integridad histórica:** `116/116` hashes SHA-256 intactos (`0` alterados)  
**Tests:** `12/12 PASS` integración Shadow (**`96/96 PASS`** regresión acumulada Fase A + C1–C5 + Fase B + Shadow)

---

## 1. Dashboard Resumen de Ejecución Shadow (§4)

Se ejecutó [identityShadowRunner.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityShadowRunner.js) reutilizando directamente los resolvers de Fase B mediante [identityShadowAdapter.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityShadowAdapter.js) sobre un batch vivo de **StatsHub MCP del 2026-12-06 y 2026-12-07** (`49` competiciones, `72` partidos, `40` player props de `getPropScreener`, `25` team props de `getTeamPropScreener` y `3` partidos de `getTeamNews` con `17` ausencias reales).

| Indicador Shadow | Valor Medido |
|---|---:|
| **Entidades / verificaciones procesadas (deduplicadas)** | **`488`** |
| **Coincidencias entre resolver actual y Fase B (`MATCH`)** | **`337`** (`69.06%`) |
| **Discrepancias registradas (`DISCREPANCY`)** | **`151`** (`30.94%`) |
| **Errores de ejecución en Shadow (`SHADOW_ERROR`)** | **`0`** (`0.00%`) |
| **Falsos positivos / colisiones potenciales del sistema actual** | **`21`** (`15` colisiones de candidatos + `6` ligas no autorizadas) |
| **Entidades `VERIFIED` (aptas para modelos en futura integración)** | **`330`** (`67.62%`) |
| **Entidades `PROBABLE` / `AMBIGUOUS`** | `0` / `0` *(retenidas en `UNRESOLVED` cuando no hay contexto suficiente)* |
| **Entidades `UNRESOLVED` (retenidas fuera de modelos)** | **`120`** (`24.59%`) |
| **Entidades `REJECTED` (no-match estricto / conflicto)** | **`38`** (`7.79%`, pares distintos en `injury_match`) |
| **Latencia media resolver actual** | **`0.067 ms`** (`32.75 ms` total) |
| **Latencia media adicional Shadow** | **`3.423 ms`** (`1,670.61 ms` total para `488` entidades) |
| **Integridad 116/116 hashes SHA-256 congelados** | **`116 intactos, 0 alterados`** |

---

## 2. Cobertura por Tipo de Entidad (§4)

| Tipo de Entidad | Total | `VERIFIED` (%) | Con ID StatsHub (%) | Con candidato Reep (%) | Discrepancias | FP potenciales en actual |
|---|---:|---:|---:|---:|---:|---:|
| **`competition`** | `49` | `16` (`32.65%`) | `100.0%` | `28.57%` | `49` | **`6`** |
| **`match`** | `72` | `72` (`100.0%`) | `100.0%` | — | `0` | `0` |
| **`team`** | `191` | `104` (`54.45%`) | `24.61%` | `32.46%` | `87` | `0` |
| **`player`** | `56` | `56` (`100.0%`) | `100.0%` | `7.14%` | `0` | `0` |
| **`candidate_id`** | `65` | `65` (`100.0%`) | `100.0%` | — | `15` | **`15`** |
| **`injury_match`** | `55` | `17` (`30.91%`) | `100.0%` | — | `0` | `0` |

*Nota sobre cobertura de `team` (`54.45% VERIFIED`):* Los `87` equipos no verificados corresponden a clubes de fixtures sin `teamId` (ej. ligas secundarias/regionales como `Salisbury`, `AFC Fylde`, `Polonia Bytom`, `Blooming`, `Guiseley` o filiales `Celta Vigo B` / `Jong FC Utrecht Youth`) que no están en el snapshot reducido de Reep; cumpliendo estrictamente §2, **no se forzó ninguna coincidencia** para inflar cobertura.

---

## 3. Errores Reales del Resolver Actual Detectados Hoy (`2026-12-06`)

### 3.1 Bug Crítico Descubierto en Vivo: `15` Colisiones Reales en `CandidateNormalizer` (`LEGACY_CANDIDATE_ID_COLLISION`)
En **65 props vivos reales del 2026-12-06**, `CandidateNormalizer.normalize()` ([candidateNormalizer.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/discovery/candidateNormalizer.js#L38)) invoca `generateCanonicalId(raw)` **antes** de mapear `raw.playerName -> player` y `raw.statType -> market`. Como resultado, para todo prop crudo de `getPropScreener`, `cleanEntity` cae a `'team'` y `cleanMarket` cae a `''`:
- En `Burnley vs Preston North End`: **`Jaydon Banel · foulsWon 0.5`**, **`Largie Ramazani · tackles 0.5`**, **`Hjalmar Ekdal · tackles 0.5`** y **`Kyle Walker · tackles 0.5`** colapsaron **todos** al mismo ID productivo `cand_can_20261206_burnleyv_team__05`!
- En `Osasuna vs Elche`: `Ezequiel Ponce · shots 0.5` y `Abel Bretones · fouls 0.5` colapsaron a `cand_can_20261206_osasunav_team__05`.
- En `Lazio vs Atalanta`: `Gianluca Gaetano · tackles 0.5` y `Nikola Krstovic · shotsOnTarget 0.5` colapsaron a `cand_can_20261206_laziovsa_team__05`.
- En `Olympique de Marseille vs Nice`: `Seidu, Alidu · foulsWon 0.5` y `Tochukwu, Nnadi · foulsWon 0.5` (ambos devueltos en formato `"Apellido, Nombre"` por StatsHub hoy!) colapsaron a `cand_can_20261206_olympiqu_team__05`.
- **Fase B SHA-256:** **`0` colisiones** (`65/65` IDs únicos deterministas).

### 3.2 `6` Falsos Positivos de Competición en Vivo (`LEGACY_COMPETITION_FALSE_POSITIVE`)
El filtro actual basado en `.includes()` (`competitionRegistry.js` / `discoveryEngine3.js`) aceptó hoy como ligas activas Tier 1 a **6 competiciones no autorizadas**:
- `Kenyan Premier League` (`Kenya`, `competition.10pchsm`) — matcheada por `.includes("premier league")`.
- `Israeli Premier League` (`Israel`, `israeli-premier-league-israel.06pnyu3`) — matcheada por `.includes("premier league")`.
- `Ukrainian Premier League` (`Ukraine`, `competition.19uqe6i`) — matcheada por `.includes("premier league")`.
- `Senegal Ligue 1` (`Senegal`, `competition.0sd5bkh`) — matcheada por `.includes("ligue 1")`.
- `Saudi Pro League` (`Saudi Arabia`, `saudi-pro-league-saudi-arabia.0wi7vkt`) — matcheada por `.includes("pro league")`.
- `Liga MX, Apertura` (`Mexico`, `liga-mx-apertura-mexico.1am1w16`) — aceptada por `.includes("liga mx")` sin `competitionId` oficial en `competitions_config.json`.

### 3.3 `13` Drifts de Slug en `competitionId` de StatsHub (`STATSHUB_COMPETITION_SLUG_DRIFT`)
StatsHub devolvió hoy `competitionId` con sufijo de país (ej. `premier-league-england.0z9xjh1`, `laliga-spain.1ddpw68`, `serie-a-italy.17atem7`, `bundesliga-germany.01t3c53` para `2. Bundesliga`) distintos a los slugs guardados en `competitions_config.json` (`premier-league.0z9xjh1`, `2-bundesliga.01t3c53`). Fase B reconcilió los **13** de forma determinista por `(namespace='competition', token base36, país)` preservando siempre el ID original de StatsHub.

### 3.4 Otras Discrepancias Útiles Registradas
- **`LEGACY_CONFIG_MISSING_COMPETITION_ID` (`2`):** `Primera Federación (ESP)` y `Ligue 2 (FRA)` figuran habilitadas en `competitions_config.json` pero sin `competitionId`/país.
- **`RESERVE_OR_YOUTH_TEAM_ISOLATED` (`2`):** `Celta Vigo B` y `Jong FC Utrecht Youth` aislados para impedir mezcla con primeros equipos.
- **`REEP_PLAYER_BRIDGE_HELD_FOR_REVIEW` (`3`):** `Sávio`, `Rodrygo` y `Richarlison` (verificados en StatsHub por `playerId`, retenidos para enlace a Reep por ser nombres de token único).
- **Tests de integración adicionales:** Validaron también prevención de inversión de localía por acentos en `TeamAnalyst` (`Atlético Madrid` vs `Atletico Madrid`) y prevención de falsos vetos en `MatchIntelligenceAnalyst` (`"Silva"` vs `"Bernardo Silva"`), además de aislamiento **fail-open** ante excepciones forzadas.

---

## 4. Respuestas Concretas de Cierre (§8)

1. **¿Funciona el resolver en paralelo?**  
   **Sí.** `IdentityShadowAdapter` ejecuta el resolver de Fase B en paralelo sobre jugadores, equipos, competiciones, partidos, normalización de candidatos y matching de bajas con `0` errores en ejecución real y protección fail-open verificada por test.
2. **¿Cuántas entidades nuevas procesó?**  
   **`488` observaciones deduplicadas** sobre datos vivos nuevos de StatsHub (`2026-12-06` y `2026-12-07`): `49` competiciones, `72` partidos, `191` equipos, `56` jugadores, `65` normalizaciones de candidatos y `55` cruces de bajas.
3. **¿Cuántas discrepancias encontró?**  
   **`151` discrepancias** (`15` colisiones de IDs en candidatos, `6` falsos positivos de ligas no autorizadas, `13` drifts de slug de `competitionId`, `2` ligas sin ID en config, `28` ligas fuera de catálogo, `85` equipos sin ID/Reep retenidos en `UNRESOLVED`, `2` filiales/juveniles aislados).
4. **¿Qué errores del resolver actual detectó?**  
   (a) **Bug crítico en vivo:** `CandidateNormalizer` colisionó **`15/65` props reales de hoy** en el mismo `candidateId` porque lee `raw.player` y `raw.market` antes de mapear `playerName` y `statType`. (b) **6 ligas no autorizadas** (`Kenyan Premier League`, `Israeli Premier League`, `Ukrainian Premier League`, `Senegal Ligue 1`, `Saudi Pro League`, `Liga MX, Apertura`) pasaron el filtro `.includes()`. (c) **13 cambios de slug** en `competitionId` de StatsHub que rompen igualdad literal. (d) **2 ligas habilitadas sin ID oficial** en `competitions_config.json`.
5. **¿Qué latencia adicional introduce?**  
   **`3.42 ms` promedio por entidad** (`1.67 s` totales para `488` entidades), insignificante frente a las llamadas MCP de red (`200–1,500 ms`).
6. **¿Se mantiene intacto el flujo productivo?**  
   **Sí, 100% intacto:** `0` archivos modificados fuera de `engine/experimental/identity/`, `0` mutaciones en objetos de entrada, almacenamiento independiente ([identity_shadow_log.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identity_shadow_log.json)) sin tocar el ledger, **`116/116` hashes SHA-256 intactos** y **`96/96` tests PASS**.

---

## 5. Entregables de Integración Shadow (`engine/experimental/identity/`)

- [identityShadowAdapter.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityShadowAdapter.js)
- [identityShadowRunner.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityShadowRunner.js)
- [test_identity_shadow_integration.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/test_identity_shadow_integration.js)
- [shadow_live_statshub_20261206.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/shadow_live_statshub_20261206.json)
- [identity_shadow_log.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identity_shadow_log.json)
- [identity_shadow_report.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identity_shadow_report.json)
- [IDENTITY_SHADOW_REPORT.md](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/IDENTITY_SHADOW_REPORT.md)

*Fuentes vivas verificadas en [StatsHub](https://www.statshub.com): [Fixtures 2026-12-06](https://www.statshub.com/?date=2026-12-06), [Fixtures 2026-12-07](https://www.statshub.com/?date=2026-12-07), [Tottenham Hotspur v Arsenal](https://www.statshub.com/fixture/tottenham-hotspur-vs-arsenal-mvxrr6/582733), [Athletic Club v Real Madrid](https://www.statshub.com/fixture/athletic-club-vs-real-madrid-mvxqs5/582679) y [Atlético Madrid v Real Betis](https://www.statshub.com/fixture/atletico-madrid-vs-real-betis-mvxqs8/582684).*
