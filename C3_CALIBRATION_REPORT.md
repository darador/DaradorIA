# DARADOR IA 2.0 — SUBFASE C3: Calibration Auditor V3 y Model Comparison Framework

**Fecha:** 2026-12-05  
**Ámbito:** Estrictamente experimental / Shadow Mode (`engine/experimental/`).  
**Garantía de aislamiento:** `PredictionEngine V1`, `RiskManager`, aprobaciones, ledger histórico y `116/116` hashes SHA-256 de predicciones congeladas permanecen **100% intactos**. Ningún modelo fue recalibrado sobre el Test Holdout ni promovido a producción.

### Entregables de Subfase C3
- Auditor de calibración y discriminación: `engine/experimental/calibration/calibrationAuditorV3.js`
- Framework de comparación pareada: `engine/experimental/calibration/modelComparisonEngine.js`
- Backtest reproducible: `engine/experimental/calibration/run_c3_backtest.js`
- Resultados JSON: `engine/experimental/calibration/c3_calibration_report.json`
- Suite unitaria: `engine/tests/test_c3_calibration_auditor.js` (**9 PASS / 0 FAIL**)
- Reporte técnico: `C3_CALIBRATION_REPORT.md`

---

## 1. Marco Matemático y Reglas de Integridad

### Métricas Binarias (`y ∈ {0, 1}`, `p ∈ (0, 1)`)
- **Brier Score:** $\text{BS} = \frac{1}{n}\sum_{i=1}^n (p_i - y_i)^2$ con **Descomposición de Murphy (1973)** sobre buckets: $\text{BS}_{\text{bucket}} = \text{REL} - \text{RES} + \text{UNC}$ (separa error de calibración `REL` de resolución/discriminación `RES`).
- **Log Loss (Cross-Entropy):** $\text{LL} = -\frac{1}{n}\sum_{i=1}^n [y_i \ln p_i + (1 - y_i)\ln(1 - p_i)]$.
- **ECE y MCE:** $\text{ECE} = \sum_b \frac{n_b}{n}|\bar{p}_b - \bar{y}_b|$ y $\text{MCE} = \max_{b:\, n_b>0}|\bar{p}_b - \bar{y}_b|$ (6 buckets: `<50%`, `50–59%`, `60–69%`, `70–79%`, `80–89%`, `>=90%`, con IC 95% de Wilson).
- **Sharpness (Gneiting et al. 2007):** $\text{Var}(p)$, $\text{SD}(p)$, distancia media a `0.50` y entropía media de Shannon $H(p)$.
- **Discriminación (ROC AUC + Slope):** Mann-Whitney U exacto con empates y guarda obligatoria (`auc = null` si `n+ < 3`, `n- < 3` o `< 3` probabilidades distintas), complementado con $\text{Slope} = \bar{p}_{y=1} - \bar{p}_{y=0}$.
- **Inferencia estadística:** **Bootstrap agrupado por partido** (`cluster = date::match`, `2.000` réplicas deterministas `Mulberry32`) con IC 95% pareado y guarda `LOW_POWER_EXPLORATORY` para segmentos con `n < 15` o `< 12` partidos.

### Métricas Ordinales (`K >= 3`, ej. 1X2 `[Local, Empate, Visitante]`)
- **Ranked Probability Score (Epstein 1969; Constantinou & Fenton 2012):**
  $$\text{RPS}(\mathbf{p}, \mathbf{e}) = \frac{1}{K - 1}\sum_{r=1}^{K-1}\left(\sum_{j=1}^r p_j - \sum_{j=1}^r e_j\right)^2$$
- **Guarda estricta:** `computeOrdinalRPS()` rechaza con `RangeError` cualquier vector con $K < 3$. **RPS NO se aplica jamás a mercados binarios como sustituto de Brier o Log Loss.**

---

## 2. Comparación Principal de Modelos (Benchmark: `M3b_Market_Shin`)

Protocolo estricto sin *leakage*: **Train Warm-up** (`2026-11-19 → 2026-11-23`, `n=31`, `26` partidos) → **Validation** (`2026-11-24 → 2026-11-26`, `n=29`, `26` partidos, donde se congeló $L_2 = 4.0$ en C2) → **Test Holdout intocado** (`2026-11-29 → 2026-12-04`, `n=18`, `15` partidos). Modelos descartados en C2 (`M1`, `M2`) quedaron segregados fuera de las tablas principales.

### A. Expanding OOS Total (`2026-11-24 → 2026-12-04`, `n = 47` picks · `41` partidos · WR obs. `63.83%`)

| Modelo | Rol | Brier `[IC 95% clust.]` | Log Loss | ECE | MCE | Sharpness (SD / H) | ROC AUC | Slope | Murphy (REL / RES) | $\Delta$ Brier vs `M3b` `[IC 95%]` (Veredicto) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`M3b_Market_Shin`** | **Benchmark** | **`0.22951`** `[0.196, 0.261]` | **`0.65023`** | `0.1148` | `0.1943` | `0.0775` / `0.665` | `0.5098` | `+0.0216` | `0.0161` / `0.0145` | *(Referencia)* |
| **`M5b_EB_Market_Shin`** | Shadow | `0.23210` `[0.193, 0.272]` | `0.65558` | `0.1449` | `0.2077` | **`0.0820`** / `0.655` | `0.4863` | `+0.0138` | `0.0238` / **`0.0242`** | `+0.00259` `[-0.0055, +0.0110]` (`p=0.596`, NS) |
| **`M0_Current_Model`** | Actual | `0.23308` `[0.169, 0.298]` | `0.65899` | `0.1009` | `0.1765` | `0.0486` / `0.568` | **`0.6196`** | **`+0.0224`** | `0.0117` / `0.0061` | `+0.00356` `[-0.0390, +0.0485]` (`p=0.871`, NS) |
| **`M4_EB_StatsOnly`** | Shadow | `0.23710` `[0.200, 0.276]` | `0.66759` | **`0.0405`** | **`0.1711`** | `0.0249` / `0.662` | **`0.3941`** | **`-0.0115`** | **`0.0051`** / `0.0026` | `+0.00758` `[-0.0135, +0.0316]` (`p=0.521`, NS) |

### B. Test Holdout Estricto — Intocado en Validación (`2026-11-29 → 2026-12-04`, `n = 18` · `15` partidos · WR `61.11%`)

| Modelo | Gap Sobreconf. | Brier Score | Log Loss | ECE | MCE | Sharpness SD | ROC AUC |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`M3b_Market_Shin`** *(Benchmark)* | **`+1.85 pp`** | **`0.21418`** | **`0.61608`** | **`0.0638`** | `0.4255` | `0.0928` | `0.7013` |
| **`M5b_EB_Market_Shin`** | `+4.88 pp` | `0.22254` | `0.63327` | `0.1266` | `0.4558` | `0.0951` | `0.6234` |
| **`M0_Current_Model`** | **`+15.22 pp`** | `0.24238` | `0.67722` | `0.1522` | **`0.6800`** | `0.0551` | **`0.7208`** |
| **`M4_EB_StatsOnly`** | `+2.04 pp` | `0.24511` | `0.68441` | `0.0658` | **`0.4086`** | `0.0205` | **`0.3442`** |

> **Hallazgo crítico de C3 (Calibración vs Sharpness/Discriminación):**
> 1. **`M4_EB_StatsOnly` cae en la trampa de colapso de Sharpness (Gneiting et al. 2007):** logra el mejor ECE (`0.0405`) comprimiendo casi todas sus predicciones al entorno de `60–64%` (`SharpSD = 0.0249`, rango `0.556–0.672`), pero **pierde toda capacidad de discriminación (`AUC = 0.394` en OOS y `0.344` en Holdout; `Slope = -0.0115`)**.
> 2. **`M0_Current_Model` conserva señal real de ordenamiento (`AUC = 0.620` OOS / `0.721` Holdout)**, pero su escala está desplazada hacia arriba (`+10.1pp` a `+15.2pp` de sobreconfianza, `MCE = 0.680` en Holdout), degradando su Brier y Log Loss.
> 3. **Ningún modelo supera aún de forma estadísticamente significativa al benchmark `M3b_Market_Shin`** (todos los IC 95% agrupados por partido cruzan cero, `p = 0.52–0.87`).

---

## 3. Reliability Diagrams (Expanding OOS, `n = 47`)

| Bucket | `M0_Current_Model` (`n`: Pred vs Obs · Gap · Wilson 95%) | `M3b_Market_Shin` (Benchmark) | `M4_EB_StatsOnly` | `M5b_EB_Market_Shin` |
| :--- | :--- | :--- | :--- | :--- |
| **`<50%`** | *(vacío)* | `n=5`: `45.6%` vs `40.0%` (`+5.6pp`) `[11.8–76.9]` | *(vacío)* | `n=5`: `46.9%` vs `40.0%` (`+6.9pp`) `[11.8–76.9]` |
| **`50–59%`** | *(vacío)* | `n=22`: `55.9%` vs `72.7%` (`-16.8pp`) `[51.8–86.8]` | `n=8`: `57.9%` vs `75.0%` (`-17.1pp`) `[40.9–92.9]` | `n=18`: `57.0%` vs `77.8%` (`-20.8pp`) `[54.8–91.0]` |
| **`60–69%`** | `n=8`: `67.7%` vs `50.0%` (`+17.7pp`) `[21.5–78.5]` | `n=16`: `62.2%` vs `56.3%` (`+6.0pp`) `[33.2–76.9]` | `n=39`: `62.9%` vs `61.5%` (`+1.4pp`) `[45.9–75.1]` | `n=19`: `63.7%` vs `52.6%` (`+11.1pp`) `[31.7–72.7]` |
| **`70–79%`** | `n=34`: `74.0%` vs `64.7%` (`+9.3pp`) `[47.9–78.5]` | `n=3`: `75.3%` vs `66.7%` (`+8.7pp`) `[20.8–93.9]` | *(vacío)* | `n=3`: `75.6%` vs `66.7%` (`+8.9pp`) `[20.8–93.9]` |
| **`80–89%`** | `n=5`: `83.6%` vs `80.0%` (`+3.6pp`) `[37.6–96.4]` | `n=1`: `80.6%` vs `100%` (`-19.4pp`) `[20.7–100]` | *(vacío)* | `n=2`: `82.1%` vs `100%` (`-17.9pp`) `[34.2–100]` |

---

## 4. Comparación Estratificada (Mercado, Rango de Cuotas y Ligas)

### A. Por Mercado (`Expanding OOS`, `n = 47`)

| Mercado (`n` / partidos / WR) | `M3b_Market_Shin` (Brier / LL / ECE) | `M0_Current` (Brier / LL / Gap) | `M4_EB_StatsOnly` (Brier / ECE / Gap) | `M5b_EB_Market_Shin` (Brier / LL / Gap) |
| :--- | :---: | :---: | :---: | :---: |
| **Córners de equipo** (`16` / `16` / `56.3%`) | **`0.2441`** / **`0.6810`** / `0.1598` | `0.2562` / `0.7069` / `+15.6pp` | `0.2560` / **`0.0765`** / `+7.7pp` | `0.2509` / `0.6956` / `+5.4pp` |
| **Goles de equipo** (`15` / `15` / `60.0%`) | **`0.2167`** / **`0.6214`** / `0.0798` | `0.2534` / `0.7030` / `+17.4pp` | `0.2356` / `0.0805` / `+2.2pp` | **`0.2173`** / **`0.6225`** / `+3.7pp` |
| **Remates al arco eq.** (`8` / `7` / `75.0%`, *baja potencia*) | `0.2389` / `0.6702` / `0.1882` | **`0.1849`** / **`0.5541`** / `-3.2pp` | `0.2250` / `0.1719` / `-15.2pp` | `0.2424` / `0.6774` / `-18.6pp` |
| **Remates de equipo** (`4` / `3` / `50.0%`, *baja potencia*) | **`0.2633`** / **`0.7203`** / `0.0449` | `0.3193` / `0.8544` / `+24.1pp` | `0.2699` / `0.3170` / `+10.6pp` | `0.2719` / `0.7379` / `+6.0pp` |
| **Tarjetas de equipo** (`4` / `4` / `100%`, *baja potencia*) | `0.1667` / `0.5246` / `0.4080` | **`0.0743`** / **`0.3169`** / `-27.1pp` | `0.1587` / `0.3982` / `-39.8pp` | `0.1524` / `0.4945` / `-39.0pp` |

### B. Por Rango de Cuotas (`Expanding OOS`, `n = 47`)

| Rango de Cuotas (`n` / partidos) | `M3b_Market_Shin` (Brier / LL / AUC / Gap) | `M0_Current_Model` | `M4_EB_StatsOnly` | `M5b_EB_Market_Shin` |
| :--- | :---: | :---: | :---: | :---: |
| **`< 1.60`** (`20` / `18`) | **`0.2294`** / **`0.6474`** / `0.6719` / `+5.1pp` | `0.2493` / `0.6928` / **`0.7656`** / **`+16.7pp`** | `0.2456` / `0.6848` / `0.4167` / `+2.4pp` | `0.2360` / `0.6611` / `0.5625` / `+7.5pp` |
| **`1.60 – 1.79`** (`17` / `16`, Sweet Spot) | `0.2277` / `0.6483` / `0.3417` / `-13.5pp` | **`0.1945`** / **`0.5747`** / **`0.7083`** / **`+1.7pp`** | `0.2171` / `0.6266` / `0.3750` / `-8.6pp` | `0.2260` / `0.6452` / `0.4333` / `-11.3pp` |
| **`>= 1.80`** (`10` / `10`, *baja potencia*) | **`0.2329`** / **`0.6588`** / **`0.7917`** / `-11.4pp` | `0.2661` / `0.7347` / `0.2500` / `+11.2pp` | `0.2541` / `0.7028` / `0.2500` / `+1.5pp` | `0.2347` / `0.6625` / `0.7500` / `-9.7pp` |

### C. Por Grupo de Liga y Ligas Individuales (`n >= 5`, `Expanding OOS`)

| Segmento (`n` / partidos) | `M3b_Market_Shin` (Brier / Gap) | `M0_Current` (Brier / Gap) | `M4_EB_StatsOnly` (Brier / Gap) | `M5b_EB_Market_Shin` (Brier / Gap) |
| :--- | :---: | :---: | :---: | :---: |
| **UEFA Competitions** (`24` / `21`) | `0.2447` / `-7.2pp` | `0.2416` / `+9.8pp` | **`0.2385`** / **`-1.1pp`** | `0.2445` / `-5.6pp` |
| **Second Tier & Other** (`16` / `13`) | **`0.2402`** / `+6.0pp` | `0.2669` / `+19.0pp` | `0.2610` / `+6.8pp` | `0.2517` / `+9.1pp` |
| **Big 5 Europe** (`4` / `4`, *baja potencia*) | `0.1324` / `-35.2pp` | **`0.0553`** / `-22.8pp` | `0.1491` / `-38.6pp` | `0.1219` / `-33.5pp` |
| **Americas** (`3` / `3`, *baja potencia*) | `0.1807` / `-7.4pp` | `0.2220` / `+8.6pp` | `0.2157` / `-4.2pp` | **`0.1754`** / `-5.1pp` |
| *— UEFA Champions League (`12` / `10`)* | `0.2476` / `-10.5pp` | **`0.2221`** / `+6.1pp` | `0.2361` / `-5.5pp` | `0.2514` / `-9.1pp` |
| *— UEFA Europa League (`6` / `5`)* | `0.2484` / `-14.2pp` | `0.2415` / `+4.9pp` | **`0.2235`** / `-4.6pp` | `0.2419` / `-11.8pp` |
| *— Serie B (`5` / `5`)* | `0.2647` / `+0.3pp` | `0.2714` / `+12.7pp` | **`0.2513`** / `+0.9pp` | `0.2671` / `+1.8pp` |

---

## 5. Estabilidad Temporal y Auditoría de Degradaciones (Transparencia Total)

### Estabilidad Temporal (`Early Validation n=29` → `Late Holdout n=18`)
- **`M0_Current_Model`:** **empeora en calibración** (`Brier +0.0151`, `ECE +0.0832`, gap sube de `+6.9pp` a **`+15.2pp`**), aunque su AUC mejora (`0.571 → 0.721`).
- **`M3b_Market_Shin`:** mejora en todos los ejes (`Brier -0.0249`, `LogLoss -0.0552`, `ECE -0.0927`, `AUC 0.405 → 0.701`).
- **`M5b_EB_Market_Shin`:** acompaña la mejora del mercado (`Brier -0.0155`, `LogLoss -0.0363`, `ECE -0.0373`, `AUC 0.411 → 0.623`).
- **`M4_EB_StatsOnly`:** deriva ligeramente en Brier (`+0.0130`) y empeora en discriminación (`AUC 0.413 → 0.344`).

### Segmentos donde los Modelos Experimentales Empeoran (sin ocultar debilidades)
La auditoría automática detectó degradaciones explícitas respecto al benchmark `M3b_Market_Shin`:
1. **`M4_EB_StatsOnly`:** empeora frente a `M3b_Market_Shin` en **discriminación global (`AUC 0.394` vs `0.510`)**, cuotas `>= 1.80` (`+0.0212` Brier), `SECOND_TIER_AND_OTHER` (`+0.0208` Brier), `Goles de equipo` (`+0.0188`), cuotas `< 1.60` (`+0.0162`) y `Córners` (`+0.0119`).
2. **`M5b_EB_Market_Shin`:** empeora levemente frente a `M3b_Market_Shin` en `SECOND_TIER_AND_OTHER` (`+0.0115` Brier), `Córners` (`+0.0068`), cuotas `< 1.60` (`+0.0066`), `Remates al arco` (`+0.0035`) y `AUC` Holdout (`0.623` vs `0.701`), debido al ruido de estimar desplazamientos por mercado $\delta_m^{\text{EB}}$ en muestras pequeñas.

---

## 6. Verificación de RPS Ordinal y Preparación para Subfase C4

- **Auditoría histórica:** `historial_picks.json` contiene **`0` registros liquidados con vector de probabilidades 1X2 completo** `[P(1), P(X), P(2)]`. Cumpliendo la restricción metodológica, **RPS NO se aplicó a los props binarios**.
- **Prueba analítica verificada (Constantinou & Fenton 2012):** ante resultado real `Local (index 0)`:
  - Pronóstico cercano a Empate `[0.2, 0.7, 0.1]` → **`RPS = 0.32500`** (Multiclass Brier = `0.38000`)
  - Pronóstico extremo hacia Visitante `[0.2, 0.1, 0.7]` → **`RPS = 0.56500`** (Multiclass Brier = `0.38000` — ciego al orden)
  - Uniforme `[1/3, 1/3, 1/3]` → `RPS(Local) = 0.27778` (`5/18`), `RPS(Empate) = 0.11111` (`2/18`).
- **Compatibilidad real verificada:** `auditOrdinalPredictions()` y `computeOrdinalRPS()` validaron los **6 vectores 1X2 reales** (`Pinnacle devig Shin`) del snapshot `c1_multibook_snapshot_20261205.json` (`sum = 1.000000` en 6/6 partidos), quedando listo para evaluar **Dixon-Coles MLE en Subfase C4**.

---

## 7. Conclusiones y Criterio de Finalización C3

1. **Verificación matemática y reproducibilidad:** `test_c3_calibration_auditor.js` pasó **9/9 pruebas** (`Brier`, `LogLoss`, `ECE`, `MCE`, identidad exacta de Murphy con error `0.000000`, `Sharpness`, `ROC AUC` con guarda de variabilidad, `RPS` ordinal con rechazo estricto de binarios $K=2$, bootstrap agrupado determinista y `116/116` hashes SHA-256 intactos).
2. **Diagnóstico estratégico clave para DARADOR:**
   - El **valor oculto** descubierto por C3 es que `M0_Current_Model` **sí tiene capacidad de discriminación (`AUC = 0.620` OOS / `0.721` Holdout; especialmente fuerte en el Sweet Spot `1.60–1.79` con `Brier 0.1945` y `AUC 0.708`)**, pero está severamente descalibrado hacia arriba en `< 1.60` (`+16.7pp`) y `>= 1.80` (`+11.2pp`).
   - **`M4_EB_StatsOnly` debe degradarse de candidato de selección** porque su bajo ECE oculta un colapso de Sharpness (`SD = 0.025`) y discriminación nula (`AUC = 0.394`).
   - **`M5b_EB_Market_Shin`** sigue siendo el mejor modelo Shadow en Brier/LogLoss para `Goles de equipo` y `Test Holdout`, aunque sin superar estadísticamente al benchmark `M3b_Market_Shin`.
3. **Estado de parada:** Subfase **C3 finalizada** sin promover ningún modelo a producción. Queda listo el terreno técnico (incluyendo **RPS ordinal verificado**) para **SUBFASE C4 — Dixon-Coles MLE por liga** en cuanto se autorice expresamente.
