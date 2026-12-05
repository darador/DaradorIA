# DARADOR IA 2.0 — SUBFASE C2: Reporte Técnico Empirical Bayes Jerárquico para Team Props

**Fecha:** 2026-12-05  
**Ámbito:** Estrictamente experimental / Shadow Mode (`engine/experimental/`).  
**Garantía de aislamiento:** `PredictionEngine V1`, `RiskManager`, aprobaciones, ledger histórico y `116/116` hashes SHA-256 de predicciones congeladas permanecen **100% inalterados**.  
**Código y artefactos reproducibles:**
- Motor matemático: `engine/experimental/calibration/empiricalBayesTeamProps.js`
- Backtest walk-forward + bootstrap agrupado: `engine/experimental/calibration/run_c2_backtest.js`
- Resultados JSON completos: `engine/experimental/calibration/c2_empirical_bayes_report.json`
- Suite unitaria: `engine/tests/test_c2_empirical_bayes.js` (**9 PASS / 0 FAIL**)

---

## 1. Auditoría Previa de Datos (Sin Asumir Independencia)

Los **193 picks auditados** del historial NO constituyen 193 observaciones independientes de Team Props:

| Dimensión | Valor Medido | Implicación Metodológica |
| :--- | :---: | :--- |
| **Total historial auditado** | `193` picks | Incluye `32` VOID (`161` liquidados totales) y `76` Player Props. |
| **Picks colectivos liquidados totales** | `85` picks (`73` partidos) | Mezcla `78` **Core Team Props** (conteos) con `7` **Doble Oportunidad** (`1X/X2` @ `1.05–1.25`, `7/7 = 100%` WR). Se separan estrictamente para no contaminar el ajuste. |
| **Cohorte principal (`Core Team Props`)** | **`78` picks en `67` partidos** | **`9` partidos contienen múltiples picks** (hasta `4` picks en *Internacional vs Vasco da Gama* 19/11). Media `1.164` picks/partido → tamaño efectivo conservador **$N_{\text{eff}} \approx 72.1$** (asumiendo $\rho_{\text{intra}} = 0.5$). |
| **Duplicados exactos** | **`0`** | Sin registros duplicados en `Core Team Props`. |
| **Distribución por mercado (`Core`)** | Córners `25` (`64.0%`), Goles `20` (`60.0%`), Remates al arco `18` (`55.6%`), Remates `9` (`44.4%`), Tarjetas `6` (`83.3%`, incluye 1 pick genérico `"Tarjetas"` de equipo normalizado) | Alta asimetría de tamaños muestrales (`n=6` a `n=25`) → el pooling parcial jerárquico es obligatorio. |
| **Distribución por liga** | **`25` ligas** (media `3.1` picks/liga; máx. Champions League `12`, Brasileirão `11`, Serie B `7`) | Imposible estimar priors por liga sin pooling fuerte; cualquier modelo plano por liga sobreajustaría. |
| **Ventana temporal y temporadas** | `2026-11-19` → `2026-12-04` (`13` fechas) | Sin cambio de temporada interno, pero mezcla ligas en cierre de calendario (Brasileirão) con ligas europeas en primera vuelta. |
| **Features prepartido disponibles** | `real_prob`: `78/78` (`100%`), `hit_rate_l10`: `78/78`, `hit_rate_l5`: `78/78`, `hit_rate_l15`: `25/78` | Suficientes para reconstruir $(k_i, n_i)$ prepartido sin *data leakage*. |
| **Cuotas de cierre y patas opuestas** | **`closingOdds = 0/78`**, **`oppositeOdds = 0/78`** | **Limitación crítica:** CLV empírico no es medible en este histórico (`N/D`) y las probabilidades *no-vig* de mercado (Proporcional y Shin) usan reconstrucción *single-sided* por margen de casa (Subfase C1), declarada explícitamente. |

### Esquema de Validación Cronológica (Zero Data Leakage)

- **Train Warm-up:** `2026-11-19` → `2026-11-23` (`31` picks, `26` partidos)
- **Validation Fold (selección exclusiva de regularización $L_2$):** `2026-11-24` → `2026-11-26` (`29` picks, `26` partidos)
- **Test Holdout (intocado durante selección):** `2026-11-29` → `2026-12-04` (`18` picks, `15` partidos)
- **Expanding Walk-Forward OOS Total (`Val + Test`):** `2026-11-24` → `2026-12-04` (**`47` picks en `41` partidos**, re-entrenando en cada fecha $d$ únicamente con `train.date < d`).

---

## 2. Modelo Matemático (Empirical Bayes Jerárquico)

### Nivel 1 — Evidencia Marginal Poblacional (Type-II MLE)

Sobre los resultados históricos estrictamente previos agrupados por categoría $g \in \{1, \dots, G\}$ con éxitos $S_g$ en $N_g$ partidos, estimamos la media global $\mu_0$ y la concentración $\kappa_0 = \alpha_0 + \beta_0$ maximizando la log-verosimilitud marginal Beta-Binomial (con $\ln\Gamma$ de Lanczos, error `< 1e-13`):

$$\ell(\mu_0, \kappa_0) = \sum_{g=1}^{G} \left[ \ln\binom{N_g}{S_g} + \ln B(\alpha_0 + S_g,\; \beta_0 + N_g - S_g) - \ln B(\alpha_0, \beta_0) \right]$$

sujeta a $\kappa_0 \in [\kappa_{\min}, \kappa_{\max}]$ y una penalización hiperprior débil $-0.05 \ln^2(\kappa/15)$ para impedir degeneración cuando la varianza entre grupos es menor a la binomial.

### Nivel 2 — Pooling Parcial Mercado + Liga

- **Prior encogido por mercado $m$:**
  $$\hat{\mu}_m = \frac{\alpha_0 + S_m}{\kappa_0 + N_m}$$
- **Ajuste jerárquico por liga $\ell$ en escala logit (con concentración $\kappa_\ell$ estimada por Type-II MLE):**
  $$\hat{\mu}_{m,\ell} = \sigma\!\left(\text{logit}(\hat{\mu}_m) + \frac{N_\ell}{N_\ell + \kappa_\ell}\big(\text{logit}(\hat{\mu}_\ell^{\text{reg}}) - \text{logit}(\mu_0)\big)\right)$$

### Nivel 3 — Predicción de Pick y Prevención de Doble Contabilización

1. **Variante `M4_EB_Hierarchical_StatsOnly` (sin mercado):**
   $$\hat{p}_i^{\text{EB-stats}} = \frac{k_i + M_{\text{eff}}\,\hat{\mu}_{m,\ell}}{n_i + M_{\text{eff}}}$$
   donde $M_{\text{eff}}$ se estima por máxima verosimilitud *leave-one-out* (LOOCV) sobre los partidos de entrenamiento, capturando automáticamente la regresión a la media causada por el sesgo de selección del screener (*Winner's Curse*).
2. **Variantes `M5a` (Proporcional) y `M5b` (Shin 1993) — `EB_Market_Anchored` sin doble contabilización:**
   $$\text{logit}(\hat{p}_i^{\text{EB-mkt}}) = \text{logit}(p_i^{\text{mkt}}) + \delta_0 + \delta_m^{\text{EB}} + \gamma_{\text{resid}}\cdot\Big(\text{logit}(\hat{p}_i^{\text{EB-stats}}) - \text{logit}(p_i^{\text{mkt}})\Big)$$
   donde **solo** ingresa la discrepancia residual ortogonal $(\text{logit}(\hat{p}_i^{\text{EB-stats}}) - \text{logit}(p_i^{\text{mkt}}))$, y $(\delta_0, \gamma_{\text{resid}})$ se estiman por MLE regularizado $L_2$ (Ridge, $\gamma_{\text{resid}} \in [0, 0.85]$) con $\delta_m^{\text{EB}} = \frac{\sum_{j \in m}(y_j - \hat{p}_j)}{\sum_{j \in m}\hat{p}_j(1-\hat{p}_j) + \kappa_{\text{res}}}$ ($\kappa_{\text{res}} = 20$). Si el mercado ya absorbió el `L10`, el optimizador encoge $\gamma_{\text{resid}} \to 0$ de forma automática.

**Referencias:** Efron & Morris (1975, *JASA*); Baio & Blangiardo (2010, *JAS*); Gelman et al. (2013, *Bayesian Data Analysis*, Cap. 5); Shin (1993) / Štrumbelj (2014).

---

## 3. Hiperparámetros Estimados (Diagnóstico sobre la Muestra `Core`, `n = 78`)

| Hiperparámetro | Valor Estimado | Interpretación Científica |
| :--- | :---: | :--- |
| **$\mu_0$ (Mercado / Liga)** | `0.6012` / `0.6027` | Tasa poblacional real de éxito en Team Props seleccionados (`~60.2%`), muy por debajo del `78.1%` que proyecta el modelo actual. |
| **$\kappa_{\text{market}}$** | `60.0` (límite superior) | La varianza observada entre los 5 mercados es estadísticamente indistinguible del ruido binomial a `n = 78` → fuerte pooling parcial (`Tarjetas` `5/6 = 83.3%` encoge a `62.2%`; `Remates` `4/9 = 44.4%` encoge a `58.1%`). |
| **$\kappa_{\text{league}}$** | `80.0` (límite superior) | Con `25` ligas en `78` picks, los desplazamientos por liga se encogen a `[-0.009, +0.005]` en logit → **protección automática contra sobreajuste por liga**. |
| **$M_{\text{eff}}$ (StatsOnly LOOCV)** | **`81.36`** | Frente al `strength = 8.0` fijo de `calibratedProbabilityModel.js`, los datos exigen ~10× más shrinkage (`~89%` peso al prior jerárquico, `~11%` al `L10` crudo) para neutralizar el *Winner's Curse* del screener. |
| **$\gamma_{\text{resid}}$ (Proporcional y Shin)** | **`0.0000`** | **Hallazgo central:** condicionando en la cuota *no-vig* del mercado, el residuo del `hit_rate_l10` aporta **cero mejora de verosimilitud fuera de muestra**. El mercado ya descuenta el `L10` del equipo. |
| **$\delta_0$ (Proporcional / Shin)** | `+0.1413` / `+0.1251` | Ligero desplazamiento positivo (en logit) atribuible al filtro de selección cualitativa de DARADOR sobre el universo de picks; menor bajo Shin porque Shin ya corrige el sesgo *favorite-longshot*. |
| **$L_2$ seleccionado en Validation** | `lambda = 4.0` | Seleccionado estrictamente sobre Validation (`n = 29`) antes de evaluar Test Holdout (`n = 18`). |

---

## 4. Comparación Cuantitativa Fuera de Muestra (Walk-Forward)

### A. Expanding Walk-Forward OOS Total (`2026-11-24` → `2026-12-04`, `n = 47` picks · `41` partidos · WR obs. `63.83%`)

| Modelo | Pred. Prom. | Gap Sobreconf. | Brier Score | Log Loss | ECE | Ext. Loss (`p>=75%`) | $\Delta$ Brier vs `M0` `[IC 95% clust.]` | $\Delta$ Brier vs `M3b` `[IC 95% clust.]` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **`M0_Current_Model`** *(actual)* | `73.92%` | **`+10.09 pp`** | `0.23308` | `0.65899` | `0.1009` | `6` | — | `+0.00356` (`p = 0.900`) |
| **`M1_No_Shrinkage`** *(L10 crudo)* | `84.82%` | **`+20.99 pp`** | `0.28094` | `1.29248` | `0.2213` | `12` | `+0.04787` (`p = 0.028`, peor) | `+0.05143` (`p = 0.260`) |
| **`M2_Fixed_BetaBinomial`** *(priors fijos)* | `71.35%` | `+7.52 pp` | `0.24015` | `0.67787` | `0.0937` | `3` | `+0.00707` (`p = 0.404`) | `+0.01063` (`p = 0.668`) |
| **`M3a_Market_Prop`** *(baseline prop.)* | `58.24%` | `-5.59 pp` | `0.22987` | `0.65103` | `0.0587` | **`0`** | `-0.00321` (`p = 0.918`) | `+0.00036` (`p = 0.639`) |
| **`M3b_Market_Shin`** *(baseline Shin)* | `58.71%` | `-5.12 pp` | **`0.22951`** | **`0.65023`** | `0.1029` | **`0`** | `-0.00356` (`p = 0.900`) | — |
| **`M4_EB_Hierarchical_StatsOnly`** | `62.05%` | **`-1.77 pp`** | `0.23710` | `0.66759` | **`0.0405`** | **`0`** | `+0.00402` (`p = 0.776`) | `+0.00758` (`p = 0.521`) |
| **`M5a_EB_Market_Anchored_Prop`** | `60.70%` | `-3.13 pp` | `0.23212` | `0.65571` | `0.1198` | `1` | `-0.00096` (`p = 0.987`) | `+0.00260` (`p = 0.570`) |
| **`M5b_EB_Market_Anchored_Shin`** | `60.89%` | **`-2.94 pp`** | **`0.23210`** | **`0.65558`** | `0.1302` | `1` | `-0.00097` (`p = 0.987`) | `+0.00259` (`p = 0.604`) |

### B. Test Holdout Estricto (Intocado en Tuning: `2026-11-29` → `2026-12-04`, `n = 18` · `15` partidos · WR obs. `61.11%`)

| Modelo | Pred. Prom. | Gap Sobreconf. | Brier Score | Log Loss | ECE |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`M0_Current_Model`** | `76.33%` | **`+15.22 pp`** | `0.24238` | `0.67723` | `0.1522` |
| **`M1_No_Shrinkage`** | `77.04%` | `+15.93 pp` | `0.26253` | `0.75620` | `0.1593` |
| **`M2_Fixed_BetaBinomial`** | `69.11%` | `+8.00 pp` | `0.24961` | `0.69973` | `0.2477` |
| **`M3a_Market_Prop`** | `62.30%` | `+1.19 pp` | `0.21462` | `0.61754` | `0.0786` |
| **`M3b_Market_Shin`** | `62.97%` | **`+1.85 pp`** | **`0.21417`** | **`0.61614`** | **`0.0401`** |
| **`M4_EB_Hierarchical_StatsOnly`** | `63.16%` | **`+2.04 pp`** | `0.24505` | `0.68443` | `0.0658` |
| **`M5a_EB_Market_Anchored_Prop`** | `65.69%` | `+4.58 pp` | `0.22288` | `0.63419` | `0.0653` |
| **`M5b_EB_Market_Anchored_Shin`** | `65.99%` | `+4.88 pp` | **`0.22254`** (`-8.2%` vs M0) | **`0.63325`** (`-6.5%` vs M0) | `0.0886` (`-41.8%` vs M0) |

### C. Resultados por Mercado Colectivo (OOS Expanding, `n = 47`)

| Mercado (`n` / partidos / WR) | `M0_Current` (Gap / Brier / LL) | `M2_FixedBeta` (Gap / Brier) | `M4_EB_StatsOnly` (Gap / Brier / ECE) | `M5b_EB_MktShin` (Gap / Brier / LL) | `M3b_MarketShin` (Gap / Brier / LL) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Córners de equipo** (`16` / `16` / `56.3%`) | `+15.6pp` / `0.2562` / `0.7069` | `+16.9pp` / `0.2685` | `+7.7pp` / `0.2560` / **`0.0765`** | `+5.4pp` / **`0.2509`** / **`0.6956`** | `+1.7pp` / **`0.2441`** / **`0.6810`** |
| **Goles de equipo** (`15` / `15` / `60.0%`) | `+17.4pp` / `0.2534` / `0.7030` | `+11.2pp` / `0.2462` | `+2.2pp` / `0.2356` / `0.0805` | `+3.7pp` / **`0.2173`** (`-14.3%`) / **`0.6225`** | `+1.9pp` / **`0.2167`** / **`0.6214`** |
| **Remates al arco de equipo** (`8` / `7` / `75.0%`) | `-3.2pp` / **`0.1849`** / `0.5541` | `-4.1pp` / `0.2094` | `-15.2pp` / `0.2250` / `0.1719` | `-18.6pp` / `0.2424` / `0.6774` | `-18.8pp` / `0.2389` / `0.6702` |
| **Remates de equipo** (`4` / `3` / `50.0%`) | `+24.1pp` / `0.3193` / `0.8544` | `+23.0pp` / `0.2739` | `+10.6pp` / `0.2699` / `0.3170` | `+6.0pp` / **`0.2719`** / **`0.7379`** | `+4.5pp` / **`0.2633`** / **`0.7203`** |
| **Tarjetas de equipo** (`4` / `4` / `100%`) | `-27.1pp` / `0.0743` | `-35.9pp` / `0.1321` | `-39.8pp` / `0.1587` | `-39.0pp` / `0.1524` | `-40.8pp` / `0.1667` |

*(Cohorte sensibilidad con `Doble Oportunidad`, `n = 54` OOS: `M3b_Market_Shin` mantiene el menor Brier `0.20387` y LogLoss `0.58959`, seguido de `M0` `0.20507` y `M5b` `0.20584` con sobreconfianza reducida de `+7.24 pp` a `-3.93 pp`).*

---

## 5. Análisis de Calibración (Reliability Diagrams, CLV y ROI)

### Reliability Diagram (Expanding OOS, `n = 47`)

| Modelo | Bucket `<60%` (`n` / Pred vs Obs / Wilson 95%) | Bucket `60–69%` | Bucket `70–79%` | Bucket `80–89%` |
| :--- | :--- | :--- | :--- | :--- |
| **`M0_Current_Model`** | *(vacío)* | `n=8` · `67.7%` vs `50.0%` (`+17.7pp`) `[21.5–78.5]` | `n=34` · `74.0%` vs `64.7%` (`+9.3pp`) `[47.9–78.5]` | `n=5` · `83.6%` vs `80.0%` (`+3.6pp`) `[37.6–96.4]` |
| **`M4_EB_StatsOnly`** | `n=8` · `57.9%` vs `75.0%` (`-17.1pp`) `[40.9–92.9]` | `n=39` · `62.9%` vs `61.5%` (`+1.4pp`) `[45.9–75.1]` | *(vacío)* | *(vacío)* |
| **`M5b_EB_MktShin`** | `n=23` · `54.8%` vs `69.6%` (`-14.7pp`) `[49.1–84.4]` | `n=19` · `63.7%` vs `52.6%` (`+11.1pp`) `[31.7–72.7]` | `n=3` · `75.6%` vs `66.7%` (`+8.9pp`) `[20.8–93.9]` | `n=2` · `82.1%` vs `100%` (`-17.9pp`) `[34.2–100]` |
| **`M3b_Market_Shin`** | `n=27` · `54.0%` vs `66.7%` (`-12.7pp`) `[47.8–81.4]` | `n=16` · `62.2%` vs `56.3%` (`+6.0pp`) `[33.2–76.9]` | `n=3` · `75.3%` vs `66.7%` (`+8.7pp`) `[20.8–93.9]` | `n=1` · `80.6%` vs `100%` (`-19.4pp`) `[20.7–100]` |

### CLV y ROI Selectivo (Expanding OOS, `n = 47`, flat 1U all-picks = `+1.69 U` / `+3.6%` ROI)

- **CLV:** **`N/D`** (`closingOdds = 0/78`). Activar captura T-5 obligatoria en Shadow antes de cualquier promoción.
- **ROI por filtro selectivo de EV:**
  - `M0_Current_Model`: aprueba `45/47` picks a `EV >= +7%` (`+1.25 U`, `+2.8%` ROI) — **no discrimina** porque infla sistemáticamente el EV.
  - `M2_Fixed_BetaBinomial`: aprueba `34/47` picks a `EV >= +7%` (`+1.73 U`, `+5.1%` ROI).
  - `M4_EB_Hierarchical_StatsOnly`: aprueba `17/47` picks a `EV >= +5%` (`11W-6L`, `64.7%` WR, **`+2.75 U`**, **`+16.2%` ROI**) y `21/47` a `EV >= +2%` (`+2.10 U`, `+10.0%` ROI).
  - `M5a/M5b_EB_Market_Anchored`: al concentrarse cerca del mercado ($\gamma_{\text{resid}} = 0$), apenas `4–5` picks superan `EV >= +2%` y **`0` picks** superan `EV >= +7%`. Esto confirma con rigor que **un modelo anclado al mercado solo puede detectar valor real si recibe covariables ortogonales que el mercado aún no haya descontado por completo** (concesión defensiva del rival, `npxG`, `Field Tilt`, `PPDA`, bajas ponderadas).

---

## 6. Limitaciones Estadísticas

1. **Tamaño muestral modesto (`n = 47` OOS en `41` partidos; `n = 18` en Test Holdout):** los intervalos de confianza agrupados por partido siguen cruzando cero (`p = 0.57–0.98` en Brier vs mercado y vs `M0`), por lo que las mejoras de Brier/LogLoss observadas en `Goles de equipo` (`-14.3%`), `Córners` y `Test Holdout` (`-8.2%`) son direccionalmente consistentes pero aún insuficientes para significancia formal $p < 0.05$.
2. **Ausencia de `closingOdds` y `oppositeOdds`:** impide medir CLV real y obliga a usar devig *single-sided* reconstruido en este histórico.
3. **Sesgo de selección del dataset histórico:** los `78` registros no son todos los partidos de las ligas sino solo los picks que pasaron los filtros del screener (`L10 >= 70%`). El $M_{\text{eff}} \approx 81$ aprendido corrige exactamente esa selección, pero si el criterio de discovery cambia, deberá re-estimarse.
4. **Insuficiencia de covariables ricas en el histórico:** solo existía `(k, n)` propio del equipo; la concesión del rival (`opponentHitRateL10/L15`) no quedó serializada numéricamente de forma uniforme en todos los registros históricos.

---

## 7. Recomendación Fundamentada (Continuar en Shadow vs Descartar)

| Modelo / Componente | Veredicto Shadow | Justificación Basada en Evidencia |
| :--- | :---: | :--- |
| **`M5b_EB_Market_Anchored_Shin`** | **CONTINUAR EN SHADOW** *(candidato principal de calibración)* | Elimina la sobreconfianza (`+10.1pp → -2.9pp` en OOS; `+15.2pp → +4.9pp` en Holdout), baja Brier (`-8.2%` en Holdout; `-14.3%` en Goles de equipo) y reduce fallos extremos (`6 → 1`). Siguiente evolución en Shadow: incorporar covariables ortogonales (concesión rival + `npxG`) para recuperar poder discriminatorio de EV sin reintroducir doble contabilización. |
| **`M4_EB_Hierarchical_StatsOnly`** | **CONTINUAR EN SHADOW** *(como sensor independiente sin cuotas)* | Logra el **mejor ECE global (`0.0405`)**, `0` fallos extremos y el mejor ROI selectivo a `EV >= +5%` (`+16.2%` en `17` picks), demostrando que la estimación de $M_{\text{eff}}$ por evidencia marginal/LOOCV supera ampliamente los priors fijos de `M2`. |
| **`M3b_Market_Shin`** | **MANTENER COMO BASELINE BENCHMARK OBLIGATORIO** | Mejor Brier (`0.2295` OOS / `0.2142` Holdout) y LogLoss (`0.6502` / `0.6161`) de los 8 modelos. Ningún modelo experimental debe considerarse candidato a producción futura si no supera consistentemente a `M3b_Market_Shin` con `n >= 200` partidos OOS y CLV positivo. |
| **`M1_No_Shrinkage`** | **DESCARTAR** | Peor modelo en todas las métricas (`Brier 0.2809`, `LogLoss 1.2925`, `ECE 0.2213`, `12` fallos extremos; significativamente peor que `M0` con `p = 0.028`). |
| **`M2_Fixed_BetaBinomial`** | **DESCARTAR PARA TEAM PROPS** | Priors fijos manuales (`strength ~ 8`) son demasiado débiles ante el sesgo de selección del screener: empeora Brier y LogLoss tanto vs `M0` como vs `M5b` y presenta `ECE = 0.2477` en Holdout. |

**Conclusión operativa:** **NO promover ningún modelo a producción.** Mantener `M5b` y `M4` en Shadow Mode, activar captura obligatoria de `oppositeOdds` y `closingOdds` (T-5), y proceder —previa autorización— a **Subfase C3 (Calibration Auditor con RPS)** para unificar la auditoría probabilística de mercados binarios y ordinales.
