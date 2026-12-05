# DARADOR IA 2.0 — Contratos de Métricas y Gobernanza Estadística (Fase A)

Este documento define las reglas canónicas de interpretación, equivalencia entre proveedores y restricciones metodológicas de las métricas utilizadas por los agentes de **DARADOR IA 2.0**.

- **Fuente de verdad local (tiempo de ejecución `O(1)`):** `engine/data/metric_contracts.json`
- **Validador y resolvedor canónico:** `engine/data/metricContracts.js`
- **Respaldo documental:** Servidor MCP `nutmeg-football-docs` (`v0.17.12` · [docs.football](https://docs.football/) · [github.com/withqwerty/football-docs](https://github.com/withqwerty/football-docs))
- **Política de ejecución:** `football-docs` opera **exclusivamente offline** (diseño, auditoría y actualización de contratos). Ningún agente consulta `football-docs` en tiempo real por partido ni lo confunde con una fuente de datos deportivos en vivo.

---

## 1. Reglas Obligatorias Cross-Provider

1. **Declaración de `variant_id` (`rule_variant_id_required`):** Nunca comparar valores numéricos de métricas avanzadas (`xG`, `npxG`, `xA`, `xAG`, `PPDA`, `Field Tilt`, `Progressive Passes/Carries`, `xT`, `VAEP`) entre proveedores distintos sin citar la variante exacta.
2. **Separación estricta `xA` vs `xAG` (`rule_xa_vs_xg_assisted`):**
   - `xa` (`xa.opta`, `xa.fbref`): modelo a nivel de pase que valora **todos** los pases completados, haya remate o no.
   - `xg_assisted` / `xAG` (`xg_assisted.statsbomb-hudl`, `fbref`, `understat`, `wyscout`, `asa`): suma del `xG` del tiro tras un pase clave (*shot-linked*). Understat y Wyscout lo llaman "xA", pero **no es comparable** con `xa.opta`.
3. **Separación estricta `xG` vs `npxG` (`rule_xg_vs_npxg`):**
   - Hudl StatsBomb etiqueta como `xG` lo que en realidad es **non-penalty (`NP xG`)**; FBref, Opta, Wyscout y Understat incluyen penales (valorados entre `0.76` y `0.79`).
   - Al estimar fuerza repetible de equipo o jugador, preferir `npxG` y distinguir suma simple de tiros vs agregación acumulativa por posesión (`1 - Π(1 - xG)`).
4. **Regla Opta F24 para Remates al Arco (`rule_opta_sot_blocked_woodwork`):**
   - Evaluar `qualifier 82` (*blocked shot*) **antes** de clasificar `typeId 15` como remate al arco atajado.
   - `typeId 14` (poste/travesaño) **no** cuenta como remate al arco salvo desvío previo del arquero.
5. **Exclusión de goles en contra (`rule_own_goal_exclusion`):** Opta `typeId 16` con `qualifier 28` cuenta para goles de equipo / 1X2, pero **nunca** para `goals` ni `scoredOrAssisted` de un jugador.
6. **Divergencia en Entradas (`rule_tackle_provider_divergence`):** Opta `typeId 7` (`0=fail, 1=wins ball`) no es equivalente 1:1 a las métricas defensivas de Wyscout (*defensive duels won* + *sliding tackles*).

---

## 2. Mercados Canónicos de DARADOR y Equivalencias por Proveedor

Todos los mercados se resuelven mediante `resolveCanonicalStatType(market, rawStatType)` en `engine/data/metricContracts.js`, eliminando fallbacks silenciosos (como el antiguo ruteo erróneo de `Faltas recibidas` -> `fouls` o `Gol o Asistencia` -> `shots` en `playerAnalyst.js`).

| `canonicalStatType` | Nombre en Tablero | Ámbito | Equivalencia Opta F24 (Referencia `football-docs`) | Caveats Críticos de Liquidación | Agentes |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `shots` | Remates totales | Ambos | `typeId 13 + 14 + 15 + 16` (sin `qual 28`) | Incluye bloqueados (`qual 82`) y al palo (`typeId 14`); excluye goles en contra. | Sofía, Valentina, Elena |
| `shotsOnTarget` | Remates al arco | Ambos | `typeId 16` (sin `qual 28`) + `typeId 15` sin `qual 82` | Excluye postes (`typeId 14`) y tiros bloqueados fuera de última línea (`qual 82`). | Sofía, Valentina, Elena |
| `fouls` | Faltas cometidas | Ambos | `typeId 4` (`outcome = 0`, committed) | Sensible a ley de ventaja y perfil arbitral (`getReferee`). | Sofía, Valentina, Camila, Elena |
| `foulsWon` | Faltas recibidas | Jugador | `typeId 4` (`outcome = 1`, fouled) | Manos del rival no generan `foulsWon`; provocar penal sí cuenta aquí pero no en `xAG`. | Sofía, Camila, Elena |
| `tackles` | Entradas (tackles) | Jugador | `typeId 7` (`0=fail, 1=wins ball`) | No mezclar Opta con Wyscout; distinguir tackles totales vs ganados. | Sofía, Camila, Elena |
| `yellowCards` | Tarjetas | Ambos | `typeId 17` (`qual 31/32/33`) | Tarjetas en el banquillo o post-pitazo suelen excluirse en liquidación. | Sofía, Valentina, Camila, Elena |
| `corners` | Córners de equipo | Equipo | `typeId 6` (`1=won`) / `Pass qual 6` | Córners señalados pero no ejecutados antes del pitazo no cuentan. | Valentina, Elena |
| `goals` | Goles | Ambos | `typeId 16` (`qual 28` = own goal) | Goles en contra no cuentan para props individuales; contrastar con `npxG`. | Sofía, Valentina, Elena |
| `assists` | Asistencias | Jugador | `Pass` con `goal assist` oficial | Excluye penales provocados/rebotes (a diferencia de Fantasy). | Sofía, Elena |
| `scoredOrAssisted` | Gol o Asistencia | Jugador | `Goal` (sin `qual 28`) OR `Assist` oficial | Evaluar participación en penales y `npxG + xAG` para sostenibilidad. | Sofía, Elena |
| `passes` | Pases | Ambos | `typeId 1` (`0=miss, 1=success`) | Distinguir intentados vs completados (`passesCompleted`). | Sofía, Valentina |
| `interceptions` | Intercepciones | Jugador | `typeId 8` (`always 1`) | No confundir con recuperaciones (`ball recoveries`) ni despejes (`typeId 12`). | Sofía |
| `aerialsWon` | Duelos aéreos ganados | Jugador | `typeId 44` (`outcome = 1`) | Requiere disputa directa con adversario. | Sofía |
| `duelsWon` | Duelos ganados | Jugador | Terrestres + aéreos ganados | Inclusión de `foulsWon` varía entre proveedores. | Sofía |
| `crosses` | Centros | Ambos | `Pass qual 2` | Covariable táctica relevante para volumen de córners. | Sofía, Valentina |
| `keyPasses` | Pases clave | Jugador | `Pass` con `shot assist` | Verificar si incluye asistencias de gol (`Chances Created`). | Sofía |
| `bigChancesCreated` | Grandes ocasiones creadas | Jugador | Etiqueta cualitativa Opta | Criterio subjetivo del proveedor; usar solo como covariable contextual. | Sofía |

---

## 3. Catálogo de las 11 Metric Cards Verificadas (`football-docs`)

| Card ID | Nombre | Disponible en StatsHub | Estado en DARADOR | Variantes Indexadas (ejemplos) | No Comparable Con |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `xg` | Expected Goals | Sí | Shadow (`matchOutcomeModel.js`) | `xg.opta`, `xg.fbref`, `xg.statsbomb-hudl`, `xg.statsbomb-cumulative`, `xg.wyscout`, `xg.understat` | `npxg` |
| `npxg` | Non-Penalty xG | No | Covariable recomendada | `npxg.statsbomb-hudl`, `npxg.fbref`, `npxg.understat` | `xg` |
| `xa` | Expected Assists (pass-level) | Sí* | Verificar variante StatsHub | `xa.opta`, `xa.fbref` | `xg_assisted` |
| `xg_assisted` | xG Assisted (`xAG`) | No | Covariable recomendada | `xg_assisted.statsbomb-hudl`, `xg_assisted.fbref`, `xg_assisted.understat`, `xg_assisted.wyscout`, `xg_assisted.asa` | `xa` |
| `field_tilt` | Field Tilt | No | Documentada (sin feed vivo) | `field_tilt.stats-perform-2016`, `field_tilt.opta-analyst`, `field_tilt.touches`, `field_tilt.driblab` | — |
| `ppda` | PPDA | No | Documentada (sin feed vivo) | `ppda.trainor-2014`, `ppda.statsbomb-hudl`, `ppda.wyscout`, `ppda.opta-analyst`, `ppda.stats-perform-2016`, `ppda.understat` | — |
| `pass_completion` | Pass Completion | Sí | Covariable disponible | `pass_completion.statsbomb-hudl`, `pass_completion.opta`, `pass_completion.wyscout` | — |
| `progressive_passes` | Progressive Passes | No | Documentada (sin feed vivo) | `progressive_passes.wyscout`, `progressive_passes.fbref-opta`, `progressive_passes.opta-analyst`, `progressive_passes.asa`, `progressive_passes.statsbomb-blog-2023` | — |
| `progressive_carries` | Progressive Carries | No | Documentada (sin feed vivo) | `progressive_carries.wyscout`, `progressive_carries.fbref-opta`, `progressive_carries.opta-analyst`, `progressive_carries.stats-perform-2019`, `progressive_carries.statsbomb-blog-2023` | — |
| `xt` | Expected Threat | No | Marco conceptual | `xt.singh-2019`, `xt.singh-open-12x8`, `xt.socceraction`, `xt.databallpy` | `vaep` |
| `vaep` | VAEP | No | Marco conceptual | `vaep.decroos-2019`, `vaep.socceraction`, `vaep.atomic` | `xt` |

*\*StatsHub expone `xA` y `xGxA`, pero no está indexado en `football-docs`; su variante exacta debe verificarse empíricamente antes de cruzarla con otros proveedores.*

---

## 4. Gobernanza por Agente del Comité

- **Sofía (`playerAnalyst.js`):** consume `getMarketContract()` para mapear todos los mercados de jugador al `statType` exacto de StatsHub y expone `resolvedStatType` + `metricContract` (referencia `football-docs` y `settlementCaveats`) en solo lectura.
- **Valentina (`teamAnalyst.js`):** referencia los contratos de `corners`, `shots`, `shotsOnTarget`, `goals`, `fouls`, `yellowCards` y las definiciones de `field_tilt`/`ppda`/`npxg` para futuras extensiones tácticas.
- **Camila (`matchContextAnalyst.js`):** cruza mercados sensibles al árbitro (`fouls`, `foulsWon`, `tackles`, `yellowCards`) respetando las advertencias sobre ley de ventaja y tarjetas fuera de campo.
- **Renata (`oddsAnalyst.js`):** evalúa liquidez, *no-vig* y CLV sin mezclar definiciones dispares entre casas.
- **Lucía (`matchIntelligenceAnalyst.js`):** verifica lesiones/alineaciones con aislamiento por mercado; en Fase B integrará resolución de identidades Reep.
- **Elena (`riskManager.js`):** mantiene intactas sus reglas de veto productivo (sin alteraciones en Fase A).

---

## 5. Verificación y Tests

```bash
node engine/tests/test_metric_contracts_phase_a.js
node engine/tests/test_sofia_player_v2.js
```
