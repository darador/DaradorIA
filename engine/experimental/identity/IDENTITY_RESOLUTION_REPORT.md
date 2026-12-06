# DARADOR IA 2.0 — FASE B: ENTITY IDENTITY RESOLUTION (REEP INTEGRATION)
## Auditoría Previa, Integración Offline de Reep, Reconciliación Histórica y Veredicto Final

**Fecha de generación:** 2026-12-05 (UTC `2026-12-06T02:28Z`)  
**Rama:** `main` · **Commit base:** `54d9c52` (Subfase C5)  
**Modo:** `SHADOW / EXPERIMENTAL` (`engine/experimental/identity/` exclusivamente)  
**Producción:** **BLOQUEADA — ZERO CAMBIOS FUERA DE `engine/experimental/identity/`**  
**Integridad histórica:** `116/116` hashes SHA-256 intactos (`0` alterados)  
**Suite de pruebas:** `19/19 PASS` en Fase B (`84/84 PASS` en regresión acumulada Fase A + C1–C5 + Fase B)

---

## 1. Resumen Ejecutivo y Clasificación Oficial

> [!IMPORTANT]
> **CLASIFICACIÓN OFICIAL FASE B:** **`PROMISING`**  
> - **Precisión en benchmark verificado:** **`1.0000` (100%)** · **False Positive Rate:** **`0.0000` (0%)** · **Recall en verificables:** **`1.0000` (100%)**.  
> - **Falsos positivos legados evitados:** **`11/11` (100%)** en casos adversariales reproducidos del código productivo actual.  
> - **NO se activa en producción** ni se modifican los resolvers productivos; el sistema queda **preparado para una futura integración controlada en Shadow Mode**, esperando autorización expresa.

**Principio rector aplicado:** *IDENTITY FIRST — PREDICTION SECOND.* Ninguna coincidencia por nombre solo ni ningún matching fuzzy produce estado `VERIFIED`; únicamente entidades `VERIFIED` sin conflictos (`can_feed_models === true`) pueden alimentar modelos predictivos, preservando siempre los IDs originales de StatsHub y usando **Reep (`2026-11-23.1`, CC0-1.0)** estrictamente como registro auxiliar offline.

---

## 2. Diagnóstico Previo Obligatorio del Código Productivo Actual (§2)

Inspección directa (solo lectura) del código actual al commit `54d9c52` confirmando y ampliando los hallazgos de la auditoría previa de `football-docs`:

| ID | Problema verificado en código actual | Archivo y líneas | Ejemplo reproducible verificado | Riesgo | Prioridad | Solución implementada en Shadow |
|---|---|---|---|---|---|---|
| **DIAG-01** | `generateCanonicalId()` trunca `match` a 8 chars, `entity` a 8, `market` a 6 y `line` a 6 | [candidateNormalizer.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/discovery/candidateNormalizer.js#L15-L27) | `"Remates"` y `"Remates al arco"` de Bukayo Saka generan exactamente el mismo ID (`cand_can_20261205_arsenalv_bukayosa_remate_msde15`). `"Manchester United vs Arsenal"` y `"Manchester City vs Chelsea"` colisionan en `manchest`. | **CRITICAL** — Fusiona cuotas de mercados/partidos distintos sobrescribiendo candidatos. | **P0** | `generateCollisionFreeCandidateId()` en [identityNormalizer.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityNormalizer.js) con SHA-256 sin truncamientos. |
| **DIAG-02** | Resolución de competiciones vía `.includes()` y bug de comparación `competitionId === c.id` | [competitionRegistry.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/data/competitionRegistry.js#L61-L85), [discoveryEngine3.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/discovery/discoveryEngine3.js#L95-L98) | `isCompetitionActive("Austrian Bundesliga") === true`, `isCompetitionActive("Russian Premier League") === true`, `findCompetition("Liga") -> "LaLiga"`. Además `discoveryEngine3.js` compara `premier-league.0z9xjh1 === "premier-league"` (siempre falso). | **HIGH** — Admite ligas fuera de catálogo (austriacas, rusas, femeninas, juveniles) como Tier 1. | **P1** | [competitionIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/competitionIdentityResolver.js) con coincidencia exacta por `(source, namespace, id)` y desambiguación obligatoria por país, género y división. |
| **DIAG-03** | Reutilización de sufijos base36 entre `competitionId` y `stageId` + 8 competiciones sin ID ni país | [competitions_config.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/storage_data/competitions_config.json#L41-L455) | Mismo token compartido entre namespaces: `08twh9o` (`Eredivisie.competitionId` vs `Liga Portugal.stageId`), `11gsq3d` (`LaLiga.stageId` vs `League One.competitionId`), `01t3c53` (`Süper Lig.stageId` vs `2. Bundesliga.competitionId`), `0atylbf` (`League Two.competitionId` vs `LaLiga 2.stageId`). 8 ligas sin `competitionId` ni país (`primera-federaci-n`, `liga-mx`, `brasileir-o-s-rie-b`, etc.). | **HIGH** — Colisión silenciosa si se busca por token sin namespace. | **P1** | Índice compuesto `(entityType, source, namespace, sourceId)` en [identityRegistry.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityRegistry.js). |
| **DIAG-04** | Matching bidireccional `.includes()` en Lucía para bajas y alineaciones | [matchIntelligenceAnalyst.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/agents/matchIntelligenceAnalyst.js#L196), [L322](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/agents/matchIntelligenceAnalyst.js#L322) | `"Silva"` matchea `"Bernardo Silva"` (falso VETO `CRITICAL`); `"Rodri"` matchea `"Rodrigo Hernandez"` (falso VETO); `"Vini Jr"` falla contra `"Vinicius Junior"` (falso negativo). `L138` trata cualquier equipo sin `"(Equipo)"` como jugador. | **CRITICAL** — Falso veto a jugadores sanos o falsa confirmación de titularidad (`conf=0.98`). | **P0** | `matchPlayerAgainstRosterItem()` en [playerIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/playerIdentityResolver.js): ID/token primero y bloqueo estricto de token único vs nombre compuesto. |
| **DIAG-05** | Duplicación real de jugadores por cambio de slug en StatsHub + ausencia de control temporal jugador-club + registros de test en stores | `research_candidates.json`, `approved_picks.json`, [provenanceGuard.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/audit/provenanceGuard.js#L31-L35) | Duplicados reales hallados: `gustavo-marques-alves-dos-santos.1pjm7hg` vs `gustavo-marques.1pjm7hg` y `simon-ebonog.1rlzdu3` vs `ebonog-simon.1rlzdu3` (mismo token base36, distinto slug). Parches manuales previos (`Banzuzi`, `Archer`, `Hojlund`). Registros test (`cand_test_agent_01`, `Jugador Vetado Test`) en stores productivos. | **HIGH** — Duplica jugadores, asigna clubes equivocados/anteriores y contamina stores. | **P1** | Consolidación por token StatsHub preservando ambos IDs + historial temporal `valid_from/valid_to/team_at_match_date` con corte anti-leakage. |
| **DIAG-06** | Detección de localía en Valentina por `match.startsWith(team)` | [teamAnalyst.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/agents/teamAnalyst.js#L103) | `"Atletico Madrid vs Betis".startsWith("Atlético Madrid") === false` → invierte `home` a `away` y consulta el split equivocado en StatsHub. | **MEDIUM-HIGH** — Split local/visitante invertido. | **P2** | Resolver localía vía `canonical_team_id === match.home_team_id`. |

*(Verificación adicional: la corrección de Fase A en [playerAnalyst.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/agents/playerAnalyst.js) sigue intacta; en [deepResearchEngine.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/research/deepResearchEngine.js#L162) persiste que `"Faltas recibidas"` no matchea `"ganada"` y cae a `'fouls'`, documentado sin modificar producción.)*

---

## 3. Auditoría Real de Capacidades de Reep (§3)

Se descargó y verificó directamente el release público oficial **`2026-11-23.1`** desde `https://data.reep.football/releases/2026-11-23.1/` (esquema `reep-public-register/5`):

| Dimensión | Evidencia verificada de Reep (`2026-11-23.1`) |
|---|---|
| **Licencia y uso** | **CC0 1.0 Universal (Public Domain)** — uso libre comercial y offline sin API key ni restricciones de redistribución. |
| **Formatos offline** | `reep-register.duckdb` (`321.4 MB`), Parquet (`entities`, `bridges`, `redirects`, `provider_aliases`, `overlay_aliases`, `overlay_links`) y `.csv.gz` nativamente legibles en Node.js (`zlib` + `readline`) sin binarios externos. |
| **Frecuencia de actualización** | Descargas públicas semanales o menos frecuentes (último stamp `2026-11-23.1`); actualizaciones diarias solo vía Reep API (llave emitida manualmente, sin endpoint de búsqueda por nombre: HTTP 410). |
| **Escala real del registro** | **`2,060,636` entidades** (`1,496,974` partidos, `470,216` jugadores, `28,648` equipos, `26,542` entrenadores, `18,477` fases, `10,100` temporadas, `6,921` árbitros, `1,654` competiciones, `1,104` estadios). |
| **Puentes y alias** | **`11,157,985` bridges** en **29 proveedores** (`opta` 2.11M, `wyscout` 1.56M, `transfermarkt` 1.51M, `whoscored` 908K, `fotmob` 897K, `api_football` 784K, `sofascore` 701K, `worldfootball` 418K, `skillcorner` 340K, `sportmonks` 332K, `impect` 308K, `driblab` 255K, `fifa` 205K, `besoccer` 201K, `sportradar` 123K, `statsbomb` 27.5K, `fbref` 17.2K, `understat` 5.9K, etc.), **`7,916` redirects**, **`162,019` Wikidata QIDs**, **`1,160,592` provider aliases** y **`887,572` overlay aliases**. |
| **¿Existe integración nativa StatsHub → Reep?** | **NO (`0` bridges de StatsHub).** StatsHub NO figura entre los 29 proveedores de Reep. Por ello se diseñó una reconciliación multi-atributo controlada y se conservan siempre los IDs originales de StatsHub. |
| **Quirks reales descubiertos en Reep** | (1) **Alias bleed juvenil/reserva:** `provider_aliases.csv` asigna `"Chelsea"` también a `Chelsea U19/U18/U17`, `"Arsenal"` a `Arsenal U18` y `"Real Madrid"` a `Real Madrid II/Under 19`. (2) **Alias bleed de división:** `"Serie A"` aparecía como alias histórico en `Serie B` (`rl1a4493c7c271de`). (3) **Homónimos reales globales:** `Arsenal` existe en `ENG`, `BLR`, `ARG`, `GDL`, `PAN`; `Liverpool` en `ENG` y `URY`. (4) **Sin DOB ni club actual en la tabla `entities`:** `entities` solo provee `(reep_id, entity_type, canonical_name, gender, country)`. |

Para operación offline rápida en el repositorio sin incluir archivos de cientos de MB, se extrajo por streaming sobre la totalidad de los 2.06M registros y 11.16M bridges un snapshot verificable ([reep_local_snapshot.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/reep_local_snapshot.json), `1.68 MB`): **`1,113` entidades reales de Reep** (`482` jugadores, `552` equipos, `79` competiciones), **`9,842` bridges multi-proveedor reales** y **`31` redirects**, cubriendo el universo completo de DARADOR más sus homónimos reales.

---

## 4. Arquitectura Experimental Implementada (§4–§8)

Todo el sistema reside aislado en `engine/experimental/identity/`:

- [identityNormalizer.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityNormalizer.js): normalización Unicode NFD + transliteración (`ø, ß, ł, đ, ç, ñ, ã, ü`), inversión `"Apellido, Nombre"`, detección de género (`M`/`F`), categoría juvenil/reserva y división, parser de tokens base36 de StatsHub (`<slug>.<token>`) y generador SHA-256 libre de colisiones.
- [identityRegistry.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityRegistry.js): modelo canónico multi-fuente para `Players`, `Teams`, `Competitions` y `Matches`, preservando siempre los IDs originales, con índices `(entityType, source, namespace, sourceId)`, historial temporal `temporal_affiliations` (`valid_from`, `valid_to`, `season`, `team_at_match_date`, `recorded_at_utc`) y compuerta `canFeedPredictiveModels()` (solo `VERIFIED` sin conflictos).
- [reePAdapter.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/reePAdapter.js): adaptador offline sobre `reep_local_snapshot.json` con seguimiento de cadenas de `redirects`, lookup por `reep_id`, `(provider, namespace, external_id)` y `qid`, filtro determinista anti-bleed juvenil (`youthConflict`) y de división (`divisionConflict`).
- [identityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityResolver.js): motor de decisión de 5 niveles y confianza basada en pesos explícitos de evidencia y penalidades de conflicto (bloqueo duro contra auto-verificación por nombre solo o fuzzy).
- [competitionIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/competitionIdentityResolver.js), [teamIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/teamIdentityResolver.js), [playerIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/playerIdentityResolver.js), [matchIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/matchIdentityResolver.js): resolvers especializados con control temporal anti-leakage y diferenciación estricta de ida/vuelta, amistosos, reprogramados y temporadas.
- [identityAudit.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityAudit.js) y [run_identity_audit.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/run_identity_audit.js): reconciliación histórica no destructiva y benchmark Precision/Recall/FPR.

---

## 5. Resultados de Reconciliación Histórica y Métricas de Calidad (§9 y §11)

Ejecutado sin modificar ningún archivo histórico sobre `competitions_config.json`, `research_candidates.json`, `approved_picks.json`, `pick_results.json` y `c5_enriched_matches_snapshot.json`:

### 5.1 Benchmark Controlado Precision / Recall / FPR (Priorizando Precision sobre Recall)

| Métrica | Sistema Productivo Actual (Legacy) | Fase B Resolver Determinista |
|---|---:|---:|
| **Precision sobre coincidencias `VERIFIED`** | Degradada por `.includes()` y truncamientos | **`1.0000` (100.0%, `8/8` TP, `0` FP)** |
| **Recall sobre entidades verificables** | — | **`1.0000` (100.0%, `8/8` verificables)** |
| **False Positive Rate (FPR)** | **`91.67%` (`11/12` adversariales erróneos)** | **`0.0000` (0.0%, `0/12` FP)** |
| **Falsos positivos legados evitados** | Baseline | **`11/11` (100% bloqueados)** |

### 5.2 Reconciliación del Universo Histórico Real de DARADOR (`1,127` Entidades)

| Entidad | Total auditado | Con ID StatsHub válido | Cobertura Reep Única | Cobertura Reep Ambigua (homónimos) | Sin match Reep | Tiempo medio |
|---|---:|---:|---:|---:|---:|---:|
| **Competiciones** | `39` | `21/39` (`53.8%`) | **`24/39` (`61.54%`)** | `0` | `15` *(incluye 6 variantes con país entre paréntesis + nombres patrocinados)* | — |
| **Equipos** | `141` | `43/141` (`30.5%`) | **`108/141` (`76.60%`)** | `31` *(homónimos globales sin país)* | `2` (`98.6%` presentes en Reep) | — |
| **Jugadores** | `89` | `49/89` (`55.1%`) | **`52/89` (`58.43%`)** *(shortlist único)* | `14` *(homónimos reales / token único)* | `19` *(incl. registros test/abreviados)* | — |
| **Partidos** | `858` | `838/858` (`97.7%`) | — *(reconciliación por `(home, away, comp, season, kickoff_utc)`)* | — | — | — |
| **TOTAL** | **`1,127`** | **`951/1,127` (`84.38%`)** | **`68.40%`** *(único no-partidos)* / **`85.13%`** *(cualquier candidato)* | `45` | `36` | **`0.54 ms`** |

### 5.3 Distribución de Estados, Confianza, Duplicados y Cola de Revisión Manual

| Estado | Cantidad | % del Total | ¿Alimenta modelos? |
|---|---:|---:|:---:|
| **`VERIFIED`** | **`1,001`** | **`88.82%`** | **SÍ** |
| `PROBABLE` | `48` | `4.26%` | **NO** |
| `AMBIGUOUS` | `23` | `2.04%` | **NO** |
| `UNRESOLVED` | `48` | `4.26%` | **NO** |
| `REJECTED` | `7` | `0.62%` | **NO** |

- **Distribución de confidence:** `[0.80–0.99]`: `1,001` (`88.8%`) · `[0.45–0.79]`: `45` (`4.0%`) · `[0.00–0.44]`: `81` (`7.2%`).
- **Duplicados reales consolidados automáticamente:** `2` duplicados de jugadores en `research_candidates.json` por cambio de slug StatsHub con mismo token base36:
  1. `gustavo-marques-alves-dos-santos.1pjm7hg` + `gustavo-marques.1pjm7hg` (token `1pjm7hg`, candidato Reep `rpb8dc7039260abc`, 14 bridges).
  2. `simon-ebonog.1rlzdu3` + `ebonog-simon.1rlzdu3` (`"Simon Ebonog"` / `"Ebonog, Simon"`, token `1rlzdu3`, candidato Reep `rpe7d06428a61a1f`, 16 bridges).
- **Contaminación de test bloqueada (`REJECTED`):** `Gabriel Barbosa` (`cand_test_agent_01` en `approved_picks.json`), `Jugador Vetado Test`, `Bukayo Saka` y `Darwin Núñez` (registros sintéticos en `research_candidates.json`).
- **Cola de revisión manual:** `135` ítems (`11` competiciones sin ID/país o con país embebido en paréntesis, `53` equipos sin StatsHub ID ni país desambiguador, `49` jugadores con homónimos en Reep o sin StatsHub ID, `22` partidos sin `matchId`/kickoff completos).

---

## 6. Respuestas Explícitas a las 10 Preguntas Obligatorias (§15)

1. **¿Qué cobertura real tiene Reep para las entidades utilizadas por DARADOR?**  
   Sobre las `269` entidades no-partido (competiciones, equipos y jugadores) presentes en el histórico de DARADOR, Reep contiene candidatos para el **`85.13%`** y ofrece coincidencia **única no ambigua para el `68.40%`**: **`76.60%`** en equipos (`108/141` únicos y `98.6%` presentes en Reep tras filtrar bleed juvenil), **`61.54%`** en competiciones (`24/39` únicos; las ausentes son mayormente nombres patrocinados como `"Liga Portugal Betclic"` / `"Trendyol Süper Lig"` o strings sucios de DARADOR como `"Premier League (England)"`), y **`58.43%`** de shortlist único por nombre en jugadores (`52/89`, aunque sin DOB en StatsHub no debe auto-enlazarse a `reep_id` sin verificación adicional).

2. **¿Qué porcentaje de entidades StatsHub puede reconciliarse con seguridad?**  
   El **`88.82%` (`1,001/1,127`)** del universo histórico se resuelve de manera automática y segura en estado `VERIFIED` (con **0% FPR** en el benchmark), elevándose al **`97.7%`** en partidos con `matchId` oficial y al **`100%`** en jugadores/equipos/competiciones que portan ID oficial de StatsHub. El `11.18%` restante queda retenido de forma segura fuera de los modelos (`PROBABLE` 4.26%, `AMBIGUOUS` 2.04%, `UNRESOLVED` 4.26%, `REJECTED` 0.62%).

3. **¿Cuántos conflictos de identidad existen?**  
   Se detectaron **`7` registros `REJECTED`** (incluyendo `4` contaminaciones sintéticas/test en stores productivos), **`2` duplicados reales de jugadores por variación de slug StatsHub**, **`4` pares de colisión de sufijo base36 entre `competitionId` y `stageId`** en `competitions_config.json`, **`3` incidentes históricos conocidos de jugador-club inválido** (`Banzuzi`, `Archer`, `Hojlund`), y **`1` riesgo real de colisión de género** (`AS Roma vs Benfica` en `UEFA Women's Champions League` dentro de `approved_picks.json`).

4. **¿Qué errores concretos tenía el sistema anterior?**  
   Los 6 defectos verificados en `DIAG-01` a `DIAG-06`: (1) colisiones exactas por truncamiento `slice(0,6)`/`slice(0,8)` en `candidateNormalizer.js` (`Remates` == `Remates al arco`), (2) `.includes()` permisivo en `competitionRegistry.js` y `discoveryEngine3.js` (`Austrian Bundesliga` y `Russian Premier League` pasan como activas), (3) mezcla sin namespace de `competitionId` y `stageId` + 8 ligas sin ID, (4) `.includes()` bidireccional en `matchIntelligenceAnalyst.js` (falsos vetos `CRITICAL` por apellidos), (5) falta de consolidación de slugs StatsHub y de control temporal jugador-club, y (6) `match.startsWith(team)` sensible a acentos en `teamAnalyst.js`.

5. **¿Cuántos falsos positivos se evitaron?**  
   En el benchmark controlado de 12 escenarios adversariales (donde el sistema legado producía **`11` falsos positivos**), el resolver de Fase B evitó **`11/11` (`100%`, `FPR = 0.0000`)**. En el histórico real, bloqueó además `126` entidades incompletas, ambiguas o contaminadas (`PROBABLE`/`AMBIGUOUS`/`UNRESOLVED`/`REJECTED`) para que no contaminen ningún modelo.

6. **¿El resolver temporal reconstruye correctamente la identidad histórica?**  
   **Sí.** Validado en los tests #7 y #17: reconstruye `team_at_match_date` a partir de intervalos `[valid_from, valid_to]` respetando un corte estricto `recorded_at_utc <= as_of_cutoff_utc` (bloqueando transferencias futuras para cero leakage retrospectivo) y rechazando (`HARD_TEAM_AT_DATE_CONFLICT`) cualquier estadística o pick que asigne al jugador a un club incorrecto en la fecha del partido.

7. **¿Qué entidades requieren revisión manual?**  
   Los **`135` ítems** de la cola de revisión manual: `11` competiciones sin ID oficial ni país (incluidas las 6 variantes con país entre paréntesis), `53` equipos históricos provenientes de `approved_picks`/`pick_results` sin `teamId` ni país que presentan homónimos en Reep (`Arsenal`, `Liverpool`, `Chelsea` sin contexto), `49` jugadores sin `playerId` o con homónimos reales en Reep (`Bruno Gomes`, `Jamerson`, nombres de token único), y `22` partidos históricos sin `matchId` ni `kickoff_utc`.

8. **¿La integración aporta una mejora real sobre el sistema anterior?**  
   **Sí, una mejora estructural inmediata y verificable.** Elimina todas las colisiones de IDs truncados, bloquea falsos vetos de Lucía, separa ligas por país/género/división/namespace, consolida duplicados de slug StatsHub, introduce control temporal jugador-club anti-leakage y agrega un registro auxiliar multi-proveedor con `9,842` bridges reales (Opta, Transfermarkt, Wyscout, FotMob, Sofascore, FBref, etc.) con latencia media de `0.54 ms`.

9. **¿Qué limitaciones impiden una integración productiva inmediata?**  
   (1) **Sin puente nativo `StatsHub ↔ Reep`:** Reep no indexa StatsHub, por lo que enlazar jugadores nuevos a `reep_id` requiere DOB o nacionalidad + club verificados (que los screeners de StatsHub no siempre devuelven sin llamada extra a `getPlayer`). (2) **Reep `entities.csv` no incluye `date_of_birth` ni club vigente** en el dump público (solo `canonical_name`, `gender`, `country` y bridges externos). (3) **Alias bleed en Reep** (juveniles/divisiones) exige mantener filtros deterministas y validación periódica al refrescar el dump semanal. (4) **Deuda de metadatos en DARADOR:** 8 competiciones en `competitions_config.json` carecen de `competitionId`/país y `approved_picks`/`pick_results` históricos carecen de `playerId`/`teamId`.

10. **¿Está preparado para una futura integración Shadow?**  
    **Sí — totalmente preparado para integración Shadow en paralelo (solo lectura / auditoría)** observando las salidas de `DiscoveryEngine3`, `CandidateNormalizer`, `MatchIntelligenceAnalyst` y `DeepResearchEngine` sin alterar ninguna decisión productiva hasta acumular validación operativa y completar la revisión de los alias de competiciones/equipos activos.

---

## 7. Garantías de Aislamiento y Verificación (§13–§14)

| Verificación | Resultado |
|---|---|
| Tests Fase B ([test_identity_resolution.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/test_identity_resolution.js)) | **`19/19 PASS`** (18 escenarios obligatorios + integridad) |
| Regresión acumulada (Fase A `9/9`, C1 `9/9`, C2 `9/9`, C3 `9/9`, C4 `14/14`, C5 `15/15`, Fase B `19/19`) | **`84/84 PASS`** |
| Integridad de predicciones congeladas (`observationTracker.verifyIntegrity()`) | **`116/116` SHA-256 intactos (`0` alterados)** |
| Archivos modificados fuera de `engine/experimental/identity/` | **`0` archivos** |
| Estado de producción | **BLOQUEADA — Intacta** |

### Entregables creados exclusivamente en `engine/experimental/identity/`
- [identityNormalizer.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityNormalizer.js)
- [identityRegistry.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityRegistry.js)
- [reePAdapter.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/reePAdapter.js)
- [identityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityResolver.js)
- [competitionIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/competitionIdentityResolver.js)
- [teamIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/teamIdentityResolver.js)
- [playerIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/playerIdentityResolver.js)
- [matchIdentityResolver.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/matchIdentityResolver.js)
- [identityAudit.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identityAudit.js)
- [run_identity_audit.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/run_identity_audit.js)
- [test_identity_resolution.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/test_identity_resolution.js)
- [reep_local_snapshot.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/reep_local_snapshot.json)
- [identity_audit_report.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/identity_audit_report.json)
- [IDENTITY_RESOLUTION_REPORT.md](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/identity/IDENTITY_RESOLUTION_REPORT.md)
