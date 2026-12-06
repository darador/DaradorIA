# DARADOR IA 2.0 — SUBFASE C5: MARKET-ANCHORED PREDICTIVE ENHANCEMENT
## Reporte Científico, Auditoría Forense, Ablation, CLV y Veredicto Final

**Fecha de generación:** 2026-12-05 (UTC `2026-12-06T01:33:48Z`)  
**Rama:** `main` · **Commit base:** `730457d` (Subfase C4)  
**Modo:** `SHADOW / EXPERIMENTAL` (`engine/experimental/` exclusivamente)  
**Producción:** **BLOQUEADA — ZERO CAMBIOS EN PRODUCCIÓN**  
**Integridad histórica:** `116/116` hashes SHA-256 intactos (`0` alterados)  
**Suite de pruebas:** `15/15 PASS` en C5 (`65/65 PASS` en regresión acumulada Fase A + C1–C5)

---

## 1. Resumen Ejecutivo y Clasificación Oficial

> [!IMPORTANT]
> **CLASIFICACIÓN OFICIAL SUBFASE C5:** **`INCONCLUSIVE`**  
> - **NO** se promueve ninguna variante `M6` a producción.  
> - **`M3b_Market_Shin` se mantiene como benchmark de referencia invicto** estadísticamente en 1X2.  
> - **No se avanza automáticamente a C6**; se espera autorización explícita tras revisar esta evidencia.

La Subfase C5 investigó si partir de `M3b_Market_Shin` congelado como probabilidad base (Capa A) y aplicar un ajuste residual regularizado en espacio log-odds multinomial con variables estadísticas y contextuales estrictamente prepartido (Capas B–D) logra superar de forma estadísticamente demostrable al mercado.

### Hallazgos clave en una vista
1. **Auditoría forense del hallazgo `ridgeLambda` de C4:** Reproducido al 100% (`-0.11854` en LogLoss en Validación `n=164`, `0` fugas temporales), pero **99%+ del efecto provino de 36 partidos de UEFA Champions League** con muestras mínimas (2–3 partidos por equipo: `-0.53695` en LogLoss). En las 4 ligas domésticas (`n=128`), `ridgeLambda` movió LogLoss solo `-0.00087` con AUC plana (`0.6468 → 0.6468`). Fue **regularización de extremos en muestra dispersa**, no señal predictiva genuina.
2. **Rendimiento Out-of-Sample (`n=52`: Test Nov 29–Dic 3 `n=32` + Holdout Post-C4 Dic 5 `n=20`):** El mejor modelo residual regularizado (`M6E_Market_RegRes`, `L2 = 160` seleccionado únicamente en Validación) mostró una mejora numérica marginal sobre `M3b_Market_Shin` en RPS (`0.21330` vs `0.21479`, $\Delta = -0.00149$, IC 95% `[-0.00488, +0.00207]`, $p_{\text{raw}}=0.400$, $p_{\text{Holm}}=1.000$) y LogLoss (`1.03625` vs `1.04755`, $\Delta = -0.01130$, IC 95% `[-0.02809, +0.00402]`, $p_{\text{raw}}=0.145$, $p_{\text{Holm}}=0.870$). **Ninguna variante alcanzó significancia estadística tras corrección Holm-Bonferroni.**
3. **Señal de alerta en selección L2:** En la grilla de validación (`L2 ∈ {2, 5, 10, 20, 40, 80, 160}`), tanto el RPS como el LogLoss mejoraron **monotónicamente hacia el límite superior `L2 = 160`**, empujando los pesos residuales hacia cero (de vuelta hacia `M3b_Market_Shin`).
4. **Experimento Premier League con `xG / tiros / SOT` reales (`n=27` walk-forward):** La mayoría de las señales de volumen (`sot_diff_gap` $r=0.8185$, `xg_diff_gap` $r=0.7219$) y rating (`elo_sos_gap` $r=0.8224$, `weighted_goal_diff_gap` $r=0.8075$) presentan **alta redundancia con el mercado**. Solo la divergencia residual (`model_vs_market_logit_*`, $|r| \le 0.036$) y la reversión de definición (`finishing_overperf_gap = G - xG`, $r=0.1953$; `shots_conversion_gap`, $r=0.1341$) son ortogonales al mercado. Sin embargo, eliminar el bloque `xG/tiros` en ablación solo degradó RPS en `+0.00009` (`n=27`, no concluyente).
5. **Auditoría CLV Full-Book (Opening vs Closing Sharp `Betfair Exchange`, `n=20` partidos del 2026-12-05):** Separando estrictamente los 5 ejes de la Sección 9, cuando `M6-E` discrepó con la apertura (`13` señales con EV estimado $>1\%$, media `+6.12%`), el **CLV real contra el cierre sharp de Betfair Exchange fue NEGATIVO (`-2.96%` vs Shin cierre, `-2.15%` ratio de precio, solo `30.8%` de señales con CLV positivo)**. Aunque el ROI realizado en esas 13 jugadas fue `+20.77%` (`+2.70u`, 4/13 aciertos), el CLV negativo demuestra que fue varianza de muestra pequeña, no ventaja estructural sobre el mercado sharp.

---

## 2. Auditoría Previa de Datos, Cobertura y Timestamps (§2 y §4)

### 2.1 Universo del Snapshot C5 (`c5_enriched_matches_snapshot.json`)
Se construyó un snapshot histórico verificable fusionando los 789 partidos reales de C4 con **20 partidos completamente nuevos del sábado 2026-12-05** (liquidados con posterioridad al cierre de C4 a las 11:18 ART), más estadísticas partido a partido de `StatsHub getTeamPerformance(limit: 10)` (20/20 equipos de Premier League + muestra de otras ligas) y series completas Opening/Closing de `StatsHub getMatchOdds(movement: true, movementMarket: "matchResult")` filtrando explícitamente cualquier fila con advertencia `"first-half prices mixed in"`.

| Liga | Partidos totales | Con cuotas 1X2 | Con `xG / tiros / SOT` reales | Con Open/Close CLV limpio | Holdout Post-C4 (2026-12-05) |
|---|---:|---:|---:|---:|---:|
| **Premier League** | 217 | 57 | **115** (100% Sep 12–Dic 5) | 7 | 7 |
| **LaLiga** | 186 | 36 | 20 | 4 | 4 |
| **Bundesliga** | 142 | 24 | 10 | 6 | 6 |
| **Serie A** | 174 | 33 | 10 | 3 | 3 |
| **UEFA Champions League** | 90 | 18 | 0 | 1 | 0 |
| **TOTAL** | **809** | **168** | **155** | **21** | **20** |

### 2.2 Cortes Cronológicos Estrictos (Cero Fuga Temporal)
Cada partido posee `kickoffUtc`, `predictionCutoffUtc` (media noche UTC del día del partido o anterior al kickoff) y buffer de liquidación de `+2h` post-kickoff para que ningún partido contemporáneo o incompleto contamine features prepartido:
- **`TRAIN_M6`** (`< 2026-11-24`): `79` partidos con cuotas 1X2 completas.
- **`VALIDATION_M6`** (`2026-11-24` a `2026-11-28`): `37` partidos (usado **exclusivamente** para seleccionar `L2` de `M6-E`).
- **`TEST_OOS_M6`** (`2026-11-29` a `2026-12-03`): `32` partidos out-of-sample (ventana estrictamente creciente).
- **`HOLDOUT_POST_C4_20261205`** (`2026-12-05`): `20` partidos prospectivos independientes que no existían al cerrar C4.
- **`OOS_COMBINADO`**: `52` partidos (`TEST_OOS_M6 + HOLDOUT_POST_C4_20261205`).
- **Violaciones de fuga temporal detectadas (`assertNoFeatureLeakage`):** **`0`**.

### 2.3 Cobertura de Variables Elegibles y Exclusión Formal de No Elegibles
Todas las features elegibles llevan contrato formal en [marketFeatureContracts.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketFeatureContracts.js):

| Grupo | Feature | Cobertura Todas las Ligas | Cobertura Premier League | Fuente verificable |
|---|---|---:|---:|---|
| Goles / Rating | `model_vs_market_logit_h`, `model_vs_market_logit_d` | 100.0% | 100.0% | Poisson regularizado prepartido vs `M3b` |
| Goles / Rating | `weighted_goal_diff_gap`, `venue_goal_diff_gap`, `elo_sos_gap` | 100.0% | 100.0% | Resultados previos + Elo cronológico prepartido |
| xG / Tiros (PL) | `xg_diff_gap`, `finishing_overperf_gap`, `sot_diff_gap`, `shots_conversion_gap` | 34.5% | **100.0%** | `StatsHub getTeamPerformance` (partido a partido) |
| Contexto / Forma | `rest_days_diff`, `congestion_14d_diff`, `recent_form_l5_ppg_diff`, `draw_rate_tendency` | 100.0% | 100.0% | Timestamps y resultados previos |
| Contexto / Forma | `comparable_opponent_ppg_diff` | 97.6% | 98.2% | Split cronológico por fuerza Elo comparable |

**Variables explícitamente marcadas como `NON_ELIGIBLE_HISTORICAL` (NO reconstruidas ni falsificadas):**
1. `confirmed_lineups_t60`: StatsHub marca `lineupConfirmed=true` post-partido, pero no expone histórico as-of del timestamp T-60 min. Elegible solo en shadow prospectivo en vivo con hash T-45.
2. `confirmed_injuries_and_suspensions`: `getTeamNews` entrega estado actual, sin historial punto-en-el-tiempo para partidos ya liquidados en Oct–Dic 2026.
3. `big_chances_per_match_historical`: `getTeamPerformance` solo expone `bigChances` en `totals.stats` agregado, no en `matches[]` por partido. Excluido para evitar mezcla de agregados post-kickoff.
4. `in_play_or_post_match_stats`: estrictamente prohibido.

---

## 3. Auditoría Forense Independiente del Hallazgo `ridgeLambda` de C4 (§3)

Se re-ejecutó de forma independiente el modelo Poisson/Dixon-Coles de C4 sobre exactamente los mismos conjuntos (`n=164` Validación, `n=138` OOS con cuotas), descomponiendo el efecto de `ridgeLambda ∈ {0.00, 0.05, 0.25, 0.50}` entre **4 ligas domésticas** y **UEFA Champions League**:

| `ridgeLambda` | Validation ALL (`n=164`) LL / RPS / ExtLoss | Validation DOMESTIC (`n=128`) LL / RPS / AUC-H | Validation UCL (`n=36`) LL / RPS / ExtLoss | OOS DOMESTIC (`n=120`) LL / RPS / AUC-H | OOS UCL (`n=18`) LL / RPS |
|---:|---|---|---|---|---|
| `0.00` | `1.13289` / `0.24312` / `13` | `1.01122` / `0.23026` / `0.64677` | `1.56549` / `0.28887` / `10` | `0.99777` / `0.19553` / `0.73486` | `1.69640` / `0.31487` |
| `0.05` | `1.08925` / `0.23778` / `9` | `1.01282` / `0.23026` / `0.64603` | `1.36099` / `0.26455` / `6` | `0.99754` / `0.19550` / `0.73457` | `1.66527` / `0.31269` |
| `0.25` | **`1.01435`** / `0.23036` / `6` | **`1.01035`** / `0.22970` / `0.64677` | **`1.02854`** / `0.23274` / `4` | **`0.99669`** / `0.19538` / `0.73543` | **`1.56500`** / `0.30518` |
| `0.50` | `0.99599` / `0.22649` / `5` | `1.00774` / `0.22906` / `0.64579` | `0.95424` / `0.21733` / `3` | `0.99574` / `0.19525` / `0.73514` | `1.47166` / `0.29812` |
| **$\Delta$ (`0.00 → 0.25`)** | **`-0.11854`** (`0` fugas) | **`-0.00087`** (AUC `+0.00000`) | **`-0.53695`** (`-6` pérdidas extremas) | **`-0.00108`** (vs `M3b` `0.97281`) | **`-0.13140`** |

**Conclusión forense (§3):** El salto de `-0.11854` en Validación es real y reproducible con cero fugas, pero **no proviene de nueva información predictiva**. En UCL (`n=36`), los equipos tenían apenas 2–3 partidos previos, generando parámetros sin regularizar que asignaban probabilidades extremas (media `max(p) = 0.752`, `10` derrotas con LogLoss extremo). `ridgeLambda = 0.25` simplemente comprimió esas probabilidades extremas (`0.752 → 0.673`). En las 4 ligas domésticas el efecto es prácticamente nulo (`-0.00087` en Validación, `-0.00108` en OOS) y sigue lejos de `M3b_Market_Shin` (`0.97281`).

---

## 4. Arquitectura de 4 Capas y Variantes Evaluadas (§5–§6)

Implementada estrictamente en `engine/experimental/`:
- **Capa A — Market Baseline ([marketFeaturePipeline.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketFeaturePipeline.js)):** `M3b_Market_Shin` congelado desde cuotas 1X2 verificadas, validación de timestamp pre-cutoff y registro de spread bookmaker.
- **Capa B — Feature Engineering Prepartido ([marketFeatureContracts.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketFeatureContracts.js), [marketFeaturePipeline.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketFeaturePipeline.js)):** Extracción estrictamente cronológica, estandarización e imputación **fit-only en train** (`missingFeatures` trazados explícitamente).
- **Capa C — Residual Adjustment Model ([marketResidualCalibrator.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketResidualCalibrator.js)):** Regresión logística multinomial residual estrictamente convexa optimizada con L-BFGS y penalización L2:
  $$\log\left(\frac{P_{\text{final}, k}}{P_{\text{final}, A}}\right) = \tau \cdot \log\left(\frac{P_{\text{market}, k}}{P_{\text{market}, A}}\right) + \beta_{0,k} + \mathbf{w}_k^\top \mathbf{z}, \quad k \in \{H, D\}, \quad |\delta_k| \le 1.25$$
  - `M0_Current_Model_Ref`: referencia histórica Poisson sin mercado.
  - `M3b_Market_Shin`: benchmark invicto (devig Shin congelado).
  - `M6A_Market_Calib`: solo calibración sobre mercado ($\tau$ y $\beta_0$, sin features).
  - `M6B_Market_Stats`: mercado + bloque estadístico (goles/rating y xG/tiros en PL).
  - `M6C_Market_Context`: mercado + bloque contextual (descanso/congestión/forma/rivales comparables/empates).
  - `M6D_Market_Full`: mercado + todas las variables elegibles (regularización fija moderada).
  - `M6E_Market_RegRes`: residual fuertemente regularizado con `L2` seleccionado solo en `VALIDATION_M6` (`L2 = 160`).
  - `M6F_Ablation`: variantes *leave-one-group-out* ejecutadas out-of-sample.
- **Capa D — Trazabilidad y Fallback Seguro ([marketAnchoredResidualEngine.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketAnchoredResidualEngine.js)):** Cada predicción registra `P_market`, `P_final`, `deltaPp`, `topDrivers` (valor crudo, z-score, peso, contribución logit), fuentes, cobertura y fallback automático $\delta = 0 \Rightarrow P_{\text{final}} = P_{\text{market}}$ si cobertura $< 50\%$ o muestra de entrenamiento insuficiente.

---

## 5. Resultados Principales Walk-Forward (Mismo Universo de Partidos) (§7)

### 5.1 Grilla de Selección L2 en `VALIDATION_M6` (`n=37`, Nov 24–28)

| `L2` (`M6-E`) | Validation RPS (`n=37`) | Validation LogLoss (`n=37`) | Nota diagnóstica |
|---:|---:|---:|---|
| `2` | `0.21182` | `1.03194` | Sobreajuste fuerte |
| `5` | `0.20512` | `1.00845` | Mejora monotónica |
| `10` | `0.20159` | `0.99873` | Mejora monotónica |
| `20` | `0.19827` | `0.98740` | Mejora monotónica |
| `40` | `0.19501` | `0.97501` | Mejora monotónica |
| `80` | `0.19277` | `0.96606` | Mejora monotónica |
| **`160` (seleccionado)** | **`0.19146`** | **`0.96055`** | **Aún por detrás de `M3b` (`0.19031` / `0.95507`)** |

> [!WARNING]
> En `VALIDATION_M6`, la validación empujó el hiperparámetro L2 monotónicamente al máximo de la grilla (`160`), señal clara de que el ajuste residual tiende a sobreajustar sobre muestras pequeñas y la optimización prefiere colapsarlo hacia `M3b_Market_Shin`.

### 5.2 Comparación OOS Combinado (`n=52`: Test Nov 29–Dic 3 + Holdout Post-C4 Dic 5)

| Modelo | RPS ↓ | $\Delta$ RPS vs `M3b` (IC 95%) | $p_{\text{Holm}}$ RPS | LogLoss ↓ | $\Delta$ LL vs `M3b` (IC 95%) | $p_{\text{Holm}}$ LL | Brier ↓ | Macro ECE ↓ | MCE ↓ | OVR-AUC ↑ | Disc. Slope ↑ |
|---|---:|---|---:|---:|---|---:|---:|---:|---:|---:|---:|
| `M0_Current_Model_Ref` | `0.22261` | `+0.00782` `[-0.01755, +0.03404]` | `1.000` | `1.07803` | `+0.03048` `[-0.05287, +0.11870]` | `1.000` | `0.21489` | `0.09953` | `0.63685` | `0.66279` | `0.08621` |
| **`M3b_Market_Shin` (Ref)** | **`0.21479`** | `0.00000` (Benchmark) | — | **`1.04755`** | `0.00000` (Benchmark) | — | **`0.20903`** | `0.09188` | `0.20791` | `0.68123` | `0.07990` |
| `M6A_Market_Calib` | `0.21667` | `+0.00188` `[-0.00098, +0.00470]` | `1.000` | `1.05318` | `+0.00563` `[-0.01245, +0.02256]` | `1.000` | `0.20950` | `0.08931` | `0.21381` | `0.66153` | `0.07362` |
| `M6B_Market_Stats` | `0.21476` | `-0.00003` `[-0.00713, +0.00767]` | `1.000` | `1.03394` | `-0.01361` `[-0.05022, +0.02184]` | `1.000` | `0.20553` | `0.09352` | `0.37668` | `0.68572` | `0.08848` |
| `M6C_Market_Context` | `0.21445` | `-0.00034` `[-0.00472, +0.00379]` | `1.000` | `1.04800` | `+0.00045` `[-0.02164, +0.02033]` | `1.000` | `0.20812` | `0.08208` | `0.21648` | `0.66722` | `0.07294` |
| `M6D_Market_Full` | `0.21382` | `-0.00097` `[-0.00854, +0.00659]` | `1.000` | `1.03507` | `-0.01248` `[-0.04911, +0.02105]` | `1.000` | `0.20562` | `0.08996` | `0.37005` | `0.67727` | `0.08553` |
| **`M6E_Market_RegRes`** | **`0.21330`** | `-0.00149` `[-0.00488, +0.00207]` | `1.000` | **`1.03625`** | `-0.01130` `[-0.02809, +0.00402]` | `0.870` | `0.20639` | `0.08888` | `0.20230` | `0.70318` | `0.08247` |

### 5.3 Desglose por Ventana Temporal (Transparencia de Degradaciones)

| Ventana Temporal | `n` | `M3b` RPS / LL | `M6A` RPS / LL | `M6B` RPS / LL | `M6C` RPS / LL | `M6D` RPS / LL | `M6E` RPS / LL | Significancia Holm (`M6` vs `M3b`) |
|---|---:|---|---|---|---|---|---|---|
| `VALIDATION_M6` (Nov 24–28) | 37 | **`0.19031` / `0.95507`** | `0.19319` / `0.96403` (peor) | `0.19466` / `0.96215` (peor) | `0.19605` / `0.99358` (peor) | `0.19827` / `0.98740` (peor) | `0.19146` / `0.96055` (peor) | `0/5` (`M0` sí pierde signif., $p_H \le 0.006$) |
| `TEST_OOS_M6` (Nov 29–Dic 3) | 32 | **`0.18902`** / `0.97642` | `0.19274` / `0.98390` (peor) | `0.19038` / `0.96542` | `0.19287` / `0.99000` (peor) | `0.19127` / `0.97530` | `0.18904` / `0.97051` | `0/5` ($p_H \ge 0.612$) |
| `HOLDOUT_POST_C4` (Dic 5) | 20 | `0.25602` / `1.16135` | `0.25497` / `1.16403` | `0.25377` / `1.14357` | `0.24898` / `1.14080` | `0.24990` / `1.13069` | `0.25211` / `1.14143` | `0/5` ($p_H \ge 0.318$) |
| `ALL_WALK_FORWARD` (Nov 24–Dic 5) | 89 | `0.20461` / `1.00910` | `0.20691` / `1.01612` (peor) | `0.20640` / `1.00409` | `0.20680` / `1.02538` (peor) | `0.20735` / `1.01525` (peor) | **`0.20422` / `1.00478`** | `0/5` ($p_H \ge 0.415$) |

**Observación crítica de degradaciones:** En `VALIDATION_M6` (`n=37`), **todas** las variantes `M6-A..E` empeoraron frente a `M3b_Market_Shin`. En `TEST_OOS_M6` (`n=32`), `M6-A`, `M6-C` y `M6-D` empeoraron RPS, y `M6-E` empató RPS (`+0.00002`). La pequeña ventaja numérica de `M6-E` en el combinado (`n=52`) proviene casi íntegramente de **una sola jornada** (`2026-12-05`, `n=20`, jornada atípica con múltiples sorpresas como `Napoli 0-1 Lecce`, `Frosinone 4-4 Inter`, `Monza 2-0 Como`, donde `M3b` tuvo RPS elevado `0.25602`).

### 5.4 Desglose por Liga y por Rango de Cuotas (`OOS_COMBINADO`, `n=52`)

| Segmento | `n` | `M3b` RPS | `M6E` RPS | $\Delta$ RPS (`M6E - M3b`) | `M3b` LL | `M6E` LL | $\Delta$ LL |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Premier League** | 23 | `0.20572` | `0.20533` | `-0.00039` | `1.09784` | `1.07927` | `-0.01857` |
| **LaLiga** | 11 | **`0.15416`** | `0.15546` | `+0.00130` (peor) | `0.76205` | `0.76180` | `-0.00025` |
| **Bundesliga** | 9 | `0.24986` | `0.24037` | `-0.00949` | `1.09356` | `1.06551` | `-0.02805` |
| **Serie A** | 9 | **`0.27700`** | `0.27729` | `+0.00029` (peor) | **`1.22195`** | `1.23250` | `+0.01055` (peor) |
| *Rango: Parejos (`<45%`)* | 9 | **`0.22149`** | `0.22389` | `+0.00240` (peor) | **`1.10116`** | `1.10875` | `+0.00759` (peor) |
| *Rango: Fav. moderado (`45–59%`)* | 28 | `0.22470` | `0.21995` | `-0.00475` | `1.11554` | `1.08868` | `-0.02686` |
| *Rango: Fav. fuerte (`>=60%`)* | 15 | **`0.19226`** | `0.19453` | `+0.00227` (peor) | **`0.88846`** | `0.89489` | `+0.00643` (peor) |

*Diagnostico de calibración (`Home`, OOS `n=52`):* En el bucket `50-64%`, `M6-E` redujo la brecha de sobreconfianza (`gap +1.4pp`, `56.9%` pred vs `55.6%` obs, `n=9`) respecto a `M3b` (`gap +9.3pp`, `55.4%` vs `46.2%`, `n=13`), pero empeoró ligeramente en `35-49%` (`+12.0pp` vs `+10.6pp`). Con 7–19 observaciones por bucket, todos los intervalos de Wilson 95% se superponen ampliamente.

---

## 6. Experimento Dedicado Premier League con `xG / tiros / SOT` Reales

Sobre los 57 partidos de Premier League con cuotas 1X2 y 100% cobertura real de `xG`, `shots` y `shotsOnTarget` (evaluación walk-forward `n=27`; sub-ventana OOS Dic 1–5 `n=17`):

| Modelo (Premier League con xG/SOT) | Walk-Forward (`n=27`) RPS / LL / AUC | $\Delta$ RPS vs `M3b` (IC 95%, $p_{\text{Holm}}$) | OOS Dic 1–5 (`n=17`) RPS / LL |
|---|---|---|---|
| `M0_Current_Model_Ref` | `0.18766` / `1.03327` / `0.6889` | `-0.01666` `[-0.05071, +0.01697]`, $p_H=1.000$ | `0.16992` / `0.99363` |
| **`M3b_Market_Shin`** | `0.20432` / `1.07868` / `0.6263` | Benchmark | `0.18122` / `1.03992` |
| `M6A_Market_Calib` | `0.20611` / `1.08674` / `0.6148` | `+0.00179` `[-0.00924, +0.01226]`, $p_H=1.000$ | `0.17396` / `1.02149` |
| `M6B_Market_Stats` (Goles+Rating+xG/SOT) | `0.20001` / `1.05011` / `0.6840` | `-0.00431` `[-0.02823, +0.02026]`, $p_H=1.000$ | `0.17759` / `0.99289` |
| `M6C_Market_Context` | `0.21015` / `1.13469` / `0.5270` | `+0.00583` (**degrada LL `+0.05601`** IC `[+0.008, +0.100]`) | `0.17947` / `1.06223` |
| `M6D_Market_Full` | `0.20389` / `1.08780` / `0.5991` | `-0.00043` `[-0.02393, +0.02244]`, $p_H=1.000$ | `0.18529` / `1.03448` |
| `M6E_Market_RegRes` | `0.20391` / `1.07921` / `0.6053` | `-0.00041` `[-0.00501, +0.00395]`, $p_H=1.000$ | `0.18124` / `1.03625` |

---

## 7. Ablation (`M6-F`), Redundancia con Mercado y Estabilidad Temporal (§8)

### 7.1 Ablation Out-of-Sample *Leave-One-Group-Out* (`L2 = 160`)

| Experimento / Configuración | `n` | RPS | LogLoss | $\Delta$ RPS vs `M3b` | $\Delta$ RPS al eliminar grupo (vs Full) | Interpretación |
|---|---:|---:|---:|---:|---:|---|
| **All Leagues: `FULL_M6D`** | 52 | `0.21330` | `1.03625` | `-0.00149` | `0.00000` | Referencia completa |
| All Leagues: sin `Goles/Rating` | 52 | `0.21422` | `1.04523` | `-0.00057` | `+0.00092` (LL `+0.00898`) | Mayor aporte direccional (no signif.) |
| All Leagues: sin `Contexto` | 52 | `0.21374` | `1.03722` | `-0.00105` | `+0.00044` (LL `+0.00096`) | Aporte mínimo |
| **Premier League: `FULL_M6D`** | 27 | `0.20391` | `1.07921` | `-0.00041` | `0.00000` | Referencia completa PL |
| PL: sin `Goles/Rating` | 27 | `0.20491` | `1.08570` | `+0.00058` | `+0.00100` (LL `+0.00649`) | Aporta ligeramente |
| PL: sin `xG / Tiros / SOT` | 27 | `0.20400` | `1.08126` | `-0.00032` | `+0.00009` (LL `+0.00205`) | Efecto casi neutro en `n=27` |
| PL: sin `Contexto` | 27 | **`0.20370`** | **`1.07288`** | **`-0.00063`** | **`-0.00021` (LL `-0.00633`)** | **Contexto metía ruido en PL** |

### 7.2 Redundancia con Log-Odds del Mercado (`M3b_Market_Shin`) e Importancia Estandarizada

| Feature | $\max |r|$ vs Log-Odds Mercado | Nivel de Redundancia | Magnitud $\|w\|_2$ (All / PL) | Lectura científica |
|---|---:|---|---:|---|
| `elo_sos_gap` | **`0.8224`** | `HIGH_REDUNDANCY_WITH_MARKET` | `0.0078` / — | Ya incorporado por el mercado |
| `sot_diff_gap` (PL) | **`0.8185`** | `HIGH_REDUNDANCY_WITH_MARKET` | — / `0.0260` | Ya incorporado por el mercado |
| `comparable_opponent_ppg_diff` | **`0.8090`** | `HIGH_REDUNDANCY_WITH_MARKET` | `0.0312` / `0.0254` | Alta colinealidad con Elo (`r=0.914`) |
| `weighted_goal_diff_gap` | **`0.8075`** | `HIGH_REDUNDANCY_WITH_MARKET` | `0.0191` / — | Ya incorporado por el mercado |
| `xg_diff_gap` (PL) | **`0.7219`** | `HIGH_REDUNDANCY_WITH_MARKET` | — / `0.0229` | Mercado sharp ya descuenta xG |
| `venue_goal_diff_gap` | **`0.7138`** | `HIGH_REDUNDANCY_WITH_MARKET` | `0.0222` / — | Ya incorporado por el mercado |
| `recent_form_l5_ppg_diff` | `0.6808` | `MODERATE_OVERLAP` | `0.0299` / — | Solapamiento moderado |
| `congestion_14d_diff` | `0.5792` | `MODERATE_OVERLAP` | `0.0239` / `0.0283` | Solapamiento moderado (equipos UCL) |
| `rest_days_diff` | `0.4774` | `MODERATE_OVERLAP` | `0.0312` / — | Solapamiento moderado (`r=-0.604` con cong.) |
| **`finishing_overperf_gap` (PL)** | **`0.1953`** | **`LOW_OVERLAP_INDEPENDENT`** | — / `0.0290` | **Ortogonal (`G - xG`, signo reversión `-0.023`)** |
| **`draw_rate_tendency`** | **`0.1838`** | **`LOW_OVERLAP_INDEPENDENT`** | `0.0083` / — | Ortogonal, peso pequeño |
| **`shots_conversion_gap` (PL)** | **`0.1341`** | **`LOW_OVERLAP_INDEPENDENT`** | — / `0.0255` | **Ortogonal (reversión eficacia tiro)** |
| **`model_vs_market_logit_d`** | **`0.0355`** | **`LOW_OVERLAP_INDEPENDENT`** | `0.0585` / `0.0482` | **Mayor peso residual, ortogonal al mercado** |
| **`model_vs_market_logit_h`** | **`0.0344`** | **`LOW_OVERLAP_INDEPENDENT`** | `0.0702` / `0.0416` | **Mayor peso residual, ortogonal al mercado** |

**Estabilidad temporal de coeficientes (Train temprano vs Train completo):**
- Todas las ligas: similitud coseno `0.7063`, tasa de cambio de signo `30.0%` (`STABLE` con rotación en features colineales como `elo_sos_gap`).
- Premier League xG: similitud coseno `0.6876`, tasa de cambio de signo `14.3%` (`MODERATE_DRIFT`).
- *Advertencia causal explícita:* Ningún peso en esta tabla implica causalidad; refleja correlación regularizada condicionada al mercado en una muestra pequeña.

---

## 8. Evaluación CLV Full-Book y Valor Económico — 5 Ejes Separados (§9)

Se utilizaron **cuotas completas Opening vs Closing** de `StatsHub getMatchOdds(movement: true)` sobre los `20` partidos independientes del sábado `2026-12-05`, tomando como cierre sharp **`Betfair Exchange`** (100% limpio tras filtrar avisos `"first-half prices mixed in"`):

| Eje de evaluación (§9) | `M6D_Market_Full` (`n=20`) | `M6E_Market_RegRes` (`n=20`) | Benchmark / Interpretación |
|---|---:|---:|---|
| **1. Calidad probabilística vs Opening Market (RPS)** | `0.26665` (peor que Open `0.25937`) | `0.26087` (peor que Open `0.25937`) | Closing Sharp RPS = `0.27000` (jornada muy atípica) |
| **2. Señales con EV estimado $> 1\%$ (vs Opening)** | `20` señales (EV medio `+12.37%`) | `13` señales (EV medio `+6.12%`) | El modelo cree encontrar valor donde discrepa con apertura |
| **3. CLV REAL vs Cierre Sharp (`Betfair Exchange`)** | **`-2.50%`** (Shin) / **`-1.84%`** (precio) / `30.0%` CLV+ | **`-2.96%`** (Shin) / **`-2.15%`** (precio) / `30.8%` CLV+ | **NEGATIVO: el dinero sharp se movió en contra ~70% de las veces** |
| **4. ROI Realizado (ESTRICTAMENTE EXPLORATORIO)** | `-7.40%` (`-1.48u`, 6/20 aciertos) | `+20.77%` (`+2.70u`, 4/13 aciertos) | **NO inferir rentabilidad:** `n=13–20` es puro ruido de varianza |
| **5. Separación de conclusiones** | Sin ventaja probada ni CLV positivo | Sin ventaja probada; ROI positivo con CLV `-2.96%` = suerte muestral | **NO apto para apuestas ni producción** |

*Ejemplos ilustrativos de movimiento en contra del modelo:* `Villarreal vs Real Sociedad` (Home abierto `@1.80`, `M6` estimó `64.93%` EV `+16.87%`, pero Betfair Exchange cerró en `@2.08`, CLV `-13.78%`, ganó `3-1` por varianza); `Nottingham Forest vs Brighton` (Home abierto `@2.90`, cierre sharp `@3.25`, CLV `-11.87%`, perdió `0-0`). Hubo aciertos reales de CLV como `Man Utd vs Coventry` Draw (`@4.80 → @4.00`, CLV `+18.51%`) y `Frosinone vs Inter` Home (`@7.50 → @6.40`, CLV `+15.79%`), pero fueron minoría (`30–31%`).

---

## 9. Ejemplos de Trazabilidad Capa D (`samplePredictionTracesCapaD`)

1. **`Monza vs Como` (Serie A, `2026-12-05`, resultado `2-0`, tier `HIGH`, cobertura `100%`, 6 fuentes):**
   - `M3b_Market_Shin`: `[13.00%, 19.46%, 67.54%]` → `M6E_Market_RegRes`: `[13.14%, 19.62%, 67.24%]` ($\Delta$: `[+0.14pp, +0.16pp, -0.30pp]`).
   - Top drivers: `comparable_opponent_ppg_diff` (`raw=-1.90`, `z=-2.26`, impacto logit `+0.036 H/A`), `elo_sos_gap` (`z=-2.10`, `-0.032`), `recent_form_l5_ppg_diff` (`z=-1.56`, `+0.014`).
2. **`Real Betis vs Espanyol` / partido Serie A-LaLiga `1-2` (cobertura `100%`, 6 fuentes):**
   - `M3b_Market_Shin`: `[39.64%, 25.95%, 34.41%]` → `M6E_Market_RegRes`: `[38.52%, 27.31%, 34.16%]` ($\Delta$: `[-1.11pp, +1.37pp, -0.25pp]`).
   - Top drivers: `recent_form_l5_ppg_diff` (`raw=+1.60`, `z=+1.56`, `+0.016 D/A`), `model_vs_market_logit_d` (`z=-0.33`, `+0.013 H/A`), `rest_days_diff` (`+1.80d`, `z=+0.47`).

Todos los registros incluyen timestamp de corte, lista de features imputadas (`missingFeatures: []`), y se desactivan automáticamente ($\delta=0$) si cobertura $< 50\%$.

---

## 10. Respuestas Explícitas a las 11 Preguntas Obligatorias (§13)

1. **¿La mejora de `ridgeLambda` observada en C4 es señal predictiva genuina o artefacto de muestra/regularización?**  
   **Artefacto de regularización en muestras dispersas.** El 99%+ del `-0.11854` en Validación (`n=164`) vino de 36 partidos de UCL con 2–3 juegos por equipo (`-0.53695`), donde comprimió probabilidades extremas sin mejorar discriminación en ligas domésticas (`-0.00087` LogLoss, AUC plana `0.6468`).

2. **¿Partir de `M3b_Market_Shin` mejora respecto a modelar desde cero (`M0`)?**  
   **Sí, de forma contundente.** En todo el walk-forward (`n=89`), `M3b` venció significativamente a `M0` (RPS `0.20461` vs `0.24534`, $\Delta = -0.04072$, $p_{\text{Holm}}=0.024$; LogLoss `1.00910` vs `1.21683`, $p_{\text{Holm}}=0.000$), y todos los modelos `M6` anclados al mercado heredan esa superioridad sobre `M0`.

3. **¿El ajuste residual `M6` mejora a `M3b_Market_Shin` out-of-sample?**  
   **No de forma estadísticamente demostrable.** En OOS combinado (`n=52`), `M6-E` mostró mejoras numéricas mínimas (`-0.00149` RPS, `-0.01130` LogLoss), pero todos los IC 95% incluyen `0` y todos los $p_{\text{Holm}} \ge 0.870$. En Validación (`n=37`) empeoró y en `TEST_OOS` (`n=32`) empató RPS (`+0.00002`).

4. **¿Qué grupo de variables aporta señal real independiente del mercado?**  
   Ningún grupo demostró aporte significativo OOS. En análisis de ortogonalidad, **casi todas las variables tradicionales de fuerza y volumen ya están descontadas por el mercado** (`elo_sos_gap` $r=0.822$, `sot_diff_gap` $r=0.819$, `weighted_goal_diff_gap` $r=0.808$, `xg_diff_gap` $r=0.722$). Las únicas señales genuinamente independientes del mercado son la divergencia residual (`model_vs_market_logit_*`, $|r|\le 0.036$) y las variables de reversión de definición (`finishing_overperf_gap = G - xG`, $r=0.195$; `shots_conversion_gap`, $r=0.134$).

5. **¿Qué variables resultaron redundantes con el mercado o introdujeron ruido?**  
   - **Redundantes con el mercado:** `elo_sos_gap`, `comparable_opponent_ppg_diff`, `weighted_goal_diff_gap`, `venue_goal_diff_gap`, `sot_diff_gap`, `xg_diff_gap` ($|r| > 0.71$).  
   - **Introdujeron ruido / degradación:** `M6C_Market_Context` (empeoró LogLoss en Validación `+0.0385`, en `TEST_OOS` `+0.0136` y en Premier League `+0.0560`, donde eliminar el bloque contextual en ablación *mejoró* el modelo) y `M6A_Market_Calib` (calibración pura sobre mercado empeoró RPS y LogLoss en Validación, Test y OOS combinado).

6. **¿La mejora (cuando ocurre) es estable entre ligas, períodos y rangos de cuotas?**  
   **No.** En OOS (`n=52`), `M6-E` empeoró en LaLiga (`+0.00130` RPS), Serie A (`+0.00029` RPS, `+0.01055` LL), partidos parejos `<45%` (`+0.00240`) y favoritos fuertes `>=60%` (`+0.00227`); mejoró solo en favoritos moderados `45–59%` (`-0.00475`) y en una sola fecha (`2026-12-05`).

7. **¿Mejora la calibración y/o la discriminación?**  
   Marginalmente y sin significancia estadística: en OOS combinado (`n=52`), `M6-E` bajó macro ECE (`0.09188 → 0.08888`) y subió macro OVR-AUC (`0.68123 → 0.70318`), pero perdió discriminación en `M6-A/C/D` y degradó RPS contra la cuota de apertura en el holdout (`0.26087` vs `0.25937`).

8. **¿Hay evidencia preliminar de CLV positivo o discrepancia explotable?**  
   **No — la evidencia preliminar es NEGATIVA.** En los 20 partidos del 2026-12-05 con libro completo Opening vs Closing Sharp (`Betfair Exchange`), tanto `M6-E` (`-2.96%` CLV Shin, `30.8%` CLV+) como `M6-D` (`-2.50%` CLV Shin, `30.0%` CLV+) tuvieron **CLV negativo**. El ROI realizado positivo de `M6-E` (`+20.77%` en `n=13`) es ruido muestral, no edge.

9. **¿Qué variables no pudieron evaluarse correctamente por limitaciones históricas de datos?**  
   (a) Alineaciones confirmadas T-60 min (`confirmed_lineups_t60`), (b) bajas/lesiones/sanciones punto-en-el-tiempo (`confirmed_injuries_and_suspensions`), (c) `bigChances` partido a partido en todas las ligas, (d) `xG/tiros/SOT` completos en LaLiga, Serie A, Bundesliga y UCL (solo 100% en Premier League), y (e) series Opening/Closing multi-jornada (solo disponibles de forma completa para los 20 partidos del 2026-12-05).

10. **¿Qué evidencia faltaría para justificar una fase siguiente?**  
    Al menos **`n >= 250–300` partidos OOS prospectivos** capturados en shadow mode con snapshots congelados en T-45 min de: (1) alineaciones y bajas reales, (2) `xG / npxG / finishing_overperf` en las 5 ligas, y (3) precios de apertura + cierre sharp (`Betfair Exchange` / Pinnacle), demostrando **simultáneamente**: mejora significativa en RPS/LogLoss tras Holm-Bonferroni **y CLV positivo sostenido** contra el cierre sharp.

11. **¿Conviene continuar con modelos residuales anclados al mercado, cambiar de enfoque o aceptar a `M3b_Market_Shin` como techo práctico actual para 1X2?**  
    **Aceptar a `M3b_Market_Shin` como techo práctico actual en 1X2 prepartido** con datos públicos estándar. En mercados líquidos 1X2 (Top 5 ligas), los agregados históricos de goles/Elo/xG ya están descontados en las cuotas sharp. Si se autoriza una investigación futura, el mayor potencial no está en recalibrar 1X2 con goles históricos, sino en: (a) **mercados menos líquidos** (Team Props / Player Props con Empirical Bayes de C2 y contratos de Fase A), o (b) **captura prospectiva T-45 min** de alineaciones/bajas reales y velocidad de línea.

---

## 11. Veredicto Oficial (§14) y Garantías de Aislamiento (§15)

| Dimensión | Estado |
|---|---|
| **Clasificación Oficial C5** | **`INCONCLUSIVE`** |
| **Promoción a Producción** | **NO AUTORIZADA / BLOQUEADA** |
| **Benchmark 1X2 vigente** | **`M3b_Market_Shin`** |
| **Modificaciones fuera de `engine/experimental/`** | **`0` archivos** |
| **Integridad histórica (`predictions_history.json` / congeladas)** | **`116/116` SHA-256 intactos (`0` alterados)** |
| **Tests C5 (`test_c5_market_anchored.js`)** | **`15/15 PASS`** |
| **Regresión acumulada (Fase A + C1 + C2 + C3 + C4 + C5)** | **`65/65 PASS`** |

### Artefactos entregados en `engine/experimental/`
- [marketFeatureContracts.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketFeatureContracts.js)
- [marketFeaturePipeline.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketFeaturePipeline.js)
- [marketResidualCalibrator.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketResidualCalibrator.js)
- [marketAnchoredResidualEngine.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/marketAnchoredResidualEngine.js)
- [run_c5_ablation.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/run_c5_ablation.js)
- [run_c5_backtest.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/run_c5_backtest.js)
- [test_c5_market_anchored.js](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/test_c5_market_anchored.js)
- [c5_enriched_matches_snapshot.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/c5_enriched_matches_snapshot.json)
- [c5_market_anchored_report.json](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/c5_market_anchored_report.json)
- [C5_MARKET_ANCHORED_REPORT.md](file:///c:/Users/ruben/OneDrive/Escritorio/Proyectos/DaradorIA/engine/experimental/C5_MARKET_ANCHORED_REPORT.md)

---

*Fuentes de datos verificadas en [StatsHub](https://statshub.com): [Premier League](https://statshub.com/competitions/premier-league-england), [LaLiga](https://statshub.com/competitions/laliga-spain), [Serie A](https://statshub.com/competitions/serie-a-italy), [Bundesliga](https://statshub.com/competitions/bundesliga-germany) y [UEFA Champions League](https://statshub.com/competitions/uefa-champions-league-europe).*
