# DARADOR IA 2.0 — SUBFASE C4: DIXON-COLES MLE
## Estimación de parámetros por liga, validación walk-forward y contraste contra `M3b_Market_Shin`

- **Rama / Commit base:** `main` / `a4e48fa`
- **Modo:** SHADOW / EXPERIMENTAL (`100%` aislado en `engine/experimental/`)
- **Producción:** BLOQUEADA (`PredictionEngine V1`, `RiskManager`, aprobaciones, ledger e historial `116/116` SHA-256 intactos)
- **Clasificación Final C4:** **`INCONCLUSIVE`** (para valor incremental de $\rho$/Dixon-Coles sobre Poisson independiente; **`REJECTED`** como motor 1X2 standalone frente a `M3b_Market_Shin`)

---

## 1. Auditoría Previa de Arquitectura y Datos

### 1.1 Revisión de arquitectura experimental (`C1 → C3`)
- **`marketProbabilityEngine.js` (C1):** provee `devigShin` (bisección exacta `< 1e-13`) utilizado en C4 para construir el benchmark `M3b_Market_Shin` sobre cuotas 1X2 completas.
- **`calibrationAuditorV3.js` (C3):** provee `computeOrdinalRPS`, `computeOrdinalMulticlassScores` (con guarda estricta $K \ge 3$), Wilson 95% CI y PRNG determinista `mulberry32`.
- **`historial_picks.json` (193 picks) y `pick_results.json` (54 filas):** la auditoría local confirmó `0` tripletas 1X2 liquidadas en `historial_picks.json` y únicamente `26` partidos únicos con marcador numérico en `pick_results.json`. Con 26 partidos es matemáticamente imposible estimar fuerzas de equipo y $(\rho, \xi)$ por liga.

### 1.2 Fuente histórica real y congelada para C4
Para no inventar ni fabricar ningún marcador ni completar campos ausentes con supuestos silenciosos, se capturó un **snapshot inmutable y reproducible** desde el proveedor oficial autorizado **StatsHub MCP** (`getCompetitionRound` + `getFixturesByDate` con `withOdds: true`), guardado en `engine/experimental/c4_historical_matches_snapshot.json`:

| Competición | Partidos válidos | Temp. 25/26 | Temp. 26/27 | Con cuotas 1X2 | Ventana temporal (UTC) | Rol en C4 |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| **Premier League** | 210 | 80 | 130 | 50 | `2026-02-18 → 2026-12-03` | Estimación nativa por liga |
| **LaLiga** | 182 | 40 | 142 | 32 | `2026-04-21 → 2026-12-04` | Estimación nativa por liga |
| **Serie A** | 171 | 40 | 131 | 30 | `2026-05-01 → 2026-12-04` | Estimación nativa por liga |
| **Bundesliga** | 136 | 36 | 100 | 18 | `2026-04-24 → 2026-12-04` | Transición Fallback → Nativo ($n \ge 100$) |
| **UEFA Champions League** | 90 | 0 | 90 | 18 | `2026-09-08 → 2026-11-25` | **Cohorte real de Fallback** (36 equipos, 5.0 p/eq) |
| **TOTAL** | **789** | **196** | **593** | **148** | **`2026-02-18 → 2026-12-04`** | **0 duplicados, 0 inválidos, 0 leakage** |

**Limitaciones documentadas antes de modelar:**
1. Las cuotas 1X2 de StatsHub `getFixturesByDate` reflejan el mejor precio disponible entre Bet365, BetMGM UK y Paddy Power (no Pinnacle puro), lo cual conforma un benchmark muy competitivo y de bajo margen.
2. El modelo Dixon-Coles puro usa exclusivamente marcadores pasados (goles a favor/en contra y fecha); no incorpora lesiones, alineaciones, descanso, ni xG.
3. En ~136–210 partidos/liga, la varianza muestral del parámetro $\rho$ (que solo afecta 0-0, 0-1, 1-0 y 1-1) es inherentemente elevada.

---

## 2. Arquitectura Matemática, Fórmulas y Supuestos (`dixonColesEngine.js`)

### 2.1 Tasas esperadas de goles y fuerzas de equipo
Para el partido $k$ entre local $i$ y visitante $j$:
$$\lambda_k = \exp(\mu_0 + \gamma + \alpha_i - \beta_j), \qquad \mu_k = \exp(\mu_0 + \alpha_j - \beta_i)$$
donde $\mu_0$ es el intercepto log-goles visitante, $\gamma$ la ventaja de localía en espacio logarítmico, $\alpha_i$ la fuerza ofensiva y $\beta_i$ la fuerza defensiva (a mayor $\beta_i$, menos goles concede).

- **Restricciones de identificación exactas (proyectadas en cada paso del optimizador):**
  $$\sum_{i=1}^{N} \alpha_i = 0, \qquad \sum_{i=1}^{N} \beta_i = 0$$
- **Regularización L2 documentada ($\lambda_{\text{reg}} = 0.05$):** aplicada exclusivamente sobre $(\alpha_i, \beta_i)$ — nunca sobre $\mu_0, \gamma, \rho$ — equivalente a un prior Gaussiano débil $\mathcal{N}(0, \sigma^2 = 10)$ que evita divergencias en equipos con pocos partidos sin distorsionar el MLE asintótico.
- **Modo diagnóstico `venue_split` ($4N+2$ parámetros):** también implementado (`attackHome`, `attackAway`, `defenseHome`, `defenseAway` con 4 restricciones suma-cero) para contrastar empíricamente el riesgo de sobreajuste frente a la parametrización canónica ($2N+2$).

### 2.2 Corrección de dependencia $\tau(x, y, \lambda, \mu, \rho)$ y dominio factible
Siguiendo Dixon & Coles (1997, Eq. 4):
$$\tau(x, y, \lambda, \mu, \rho) = \begin{cases} 1 - \lambda \mu \rho & (0, 0) \\ 1 + \lambda \rho & (0, 1) \\ 1 + \mu \rho & (1, 0) \\ 1 - \rho & (1, 1) \\ 1 & \text{resto} \end{cases}$$
con restricción estricta de no-negatividad $\max(-1/\lambda, -1/\mu) < \rho < \min(1/(\lambda\mu), 1)$, acotado en optimización a $\rho \in [-0.35, 0.35]$ y verificado para cada partido ($\tau > 10^{-7}$). La matriz conjunta se evalúa en $x, y \in \{0, \dots, 10\}$ (masa de cola truncada $< 10^{-4}$), se normaliza exactamente a $1$ y se derivan las probabilidades ordinales 1X2 en orden canónico **Local ($0$) $\to$ Empate ($1$) $\to$ Visitante ($2$)** con $P(H) + P(D) + P(A) = 1$.

### 2.3 Decaimiento temporal $\xi$ y estimación precuencial (sin circularidad)
$$w_k(\xi) = \exp(-\xi \cdot \Delta t_k), \qquad \Delta t_k = \frac{t_{\text{ref}} - t_k}{86400\text{ s}} > 0, \qquad \xi \in [0, 0.03]\ \text{día}^{-1}$$
Como demostraron Dixon & Coles (1997, §4.2), $\xi$ no puede maximizarse en la log-verosimilitud ponderada *in-sample* (donde $\xi \to \infty$ colapsaría todos los pesos a cero). Por ello se estima mediante **Prequential Profile Log-Likelihood** (verosimilitud predictiva secuencial cronológica en bloques semanales) **exclusivamente sobre `Train + Validation`** (`< 2026-11-06`), sin tocar jamás `Test OOS` ni el `Holdout Independiente`.

### 2.4 Método MLE y control de convergencia
- **Etapa 1 (Poisson independiente, $\rho = 0$):** problema estrictamente cóncavo resuelto mediante **L-BFGS** ($m = 10$, objetivo escalado por $1/\sum w_k$, gradiente analítico exacto, búsqueda de línea de Armijo, tolerancia $\|\nabla\|_\infty \le 10^{-7}$).
- **Etapa 2 (Dixon-Coles conjunto):** L-BFGS conjunto sobre $(\alpha, \beta, \mu_0, \gamma, \rho)$ desde 3 arranques multi-start $\rho_0 \in \{0.0, -0.08, +0.04\}$ para auditar mínimos locales.

---

## 3. Protocolo Walk-Forward y Separación de Datos

Cero fuga temporal verificada (`temporalLeakageViolations = 0`; guarda estricta `strictAntiLeakage: true` activa en cada ajuste diario):

| Split cronológico | Ventana UTC | Partidos | Uso permitido |
| :--- | :--- | :---: | :--- |
| **Train Warm-up** | `< 2026-10-15` | 475 | Entrenamiento inicial |
| **Validation Temporal** | `2026-10-15 → 2026-11-05` | 164 | Selección precuencial de $\xi$ y sensibilidad de `ridgeLambda` |
| **Test OOS** | `2026-11-06 → 2026-11-19` | 39 | Evaluación OOS con parámetros congelados (30 con cuotas 1X2) |
| **Holdout Final Independiente** | `2026-11-20 → 2026-12-04` | 111 | Holdout 100% nuevo (ajeno a C2/C3 y no usado en modelado; 108 con cuotas 1X2) |

---

## 4. Resultados de Backtesting Walk-Forward (Métricas 1X2 Exclusivas)

Convención ordinal 1X2: **Local ($0$) $\to$ Empate ($1$) $\to$ Visitante ($2$)**; RPS normalizado por $1/(K-1)$ con $K = 3$ (menor = mejor).

### 4.1 Misma muestra OOS con cuotas 1X2 (`Test + Holdout`, $n = 138$, 5 competiciones)

| Modelo | RPS [IC 95%] | Multiclass Log Loss [IC 95%] | Multiclass Brier [IC 95%] | Entropía media |
| :--- | :---: | :---: | :---: | :---: |
| **`M3b_Market_Shin` (Benchmark)** | **0.18661** `[0.160, 0.214]` | **0.95337** `[0.858, 1.064]` | **0.18816** `[0.167, 0.209]` | 0.9464 |
| `Modelo_A2_Poisson_TimeDecay` ($\rho=0, \xi=0.005$) | 0.21077 `[0.179, 0.244]` | 1.08432 `[0.951, 1.244]` | 0.20747 `[0.184, 0.233]` | 0.8886 |
| `Modelo_B_DixonColes_Global` ($\hat{\rho}_G, \xi=0.005$) | 0.21079 `[0.180, 0.245]` | 1.08464 `[0.950, 1.246]` | 0.20751 `[0.184, 0.233]` | 0.8878 |
| `Modelo_A_Poisson_Independent` ($\rho=0, \xi=0$) | 0.21114 `[0.180, 0.246]` | 1.08481 `[0.954, 1.241]` | 0.20770 `[0.184, 0.234]` | 0.8920 |
| `Modelo_C_DixonColes_PerLeague` ($\hat{\rho}_L, \hat{\xi}_L$ + Fallback) | 0.21157 `[0.180, 0.246]` | 1.08880 `[0.953, 1.251]` | 0.20787 `[0.184, 0.234]` | 0.8950 |
| `Diag_VenueSplit_4N` ($4N+2$, sobreajuste) | 0.22834 `[0.194, 0.264]` | 1.29376 `[1.073, 1.547]` | 0.21983 `[0.195, 0.245]` | 0.7798 |

### 4.2 Segregación estricta: Ligas Domésticas Nativas (`n = 120`, 0 fallback) vs Cohorte Fallback UCL (`n = 18`)

Las predicciones con fallback (`UEFA Champions League`, `n = 18`) se reportan separadas y nunca se mezclan silenciosamente con las nativas por liga:

| Subconjunto (misma muestra con cuotas 1X2) | $n$ | `Poisson_Indep` RPS / LL | `DC_Global` RPS / LL | `DC_PerLeague` RPS / LL | `M3b_Market_Shin` RPS / LL |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Domésticas Nativas (PL, LaLiga, Serie A, Bundesliga)** | **120** | **0.19507** / **0.99393** | 0.19550 / 0.99754 | 0.19640 / 1.00233 | **0.19104** / **0.97281** |
| **Fallback explícito (UEFA Champions League)** | **18** | 0.31828 / 1.69067 | 0.31269 / 1.66527 | 0.31269 / 1.66527 | **0.15710** / **0.82375** |
| **Holdout Final Independiente (`Nov 20 – Dic 4`)** | **108** | 0.21878 / 1.11926 | 0.21585 / 1.11212 | 0.21824 / 1.12237 | **0.19164** / **0.96521** |
| **OOS Total (sin filtro de cuotas, `Test + Holdout`)** | **150** | 0.20545 / 1.05437 | **0.20462** / **1.05198** | 0.20572 / 1.05693 | N/A |

**Hallazgo estructural clave:**
1. En las 4 ligas domésticas nativas (`n = 120`), **tanto `DC_Global` (`+0.00043` RPS) como `DC_PerLeague` (`+0.00133` RPS) rinden levemente PEOR que el simple `Poisson_Independent`**, mientras `M3b_Market_Shin` lidera en RPS (`0.19104`), LogLoss (`0.97281`) y Brier (`0.19208`).
2. En el conjunto total (`n = 150`), el minúsculo beneficio puntual de `DC_Global` (`-0.00083` RPS vs `Poisson_Independent`) proviene **100% del decaimiento temporal $\xi = 0.005$** (`Poisson_TimeDecay` logra `0.20461` RPS y `1.05170` LL); el **efecto puro de $\rho$ es prácticamente nulo (`+0.00001` RPS, $p = 0.949$)**.
3. La parametrización `venue_split` ($4N+2$) sobreajusta severamente (`+0.209` LogLoss sobre canónica $2N+2$).

---

## 5. Comparaciones Pareadas, IC 95% y Control Holm-Bonferroni (`B = 2000`, semilla `20261205`)

Convención: negativo = Modelo A mejora (menor error) respecto a Modelo B.

### 5.1 OOS con cuotas 1X2 ($n = 138$, 5 competiciones)

| Comparación (A − B) | $\Delta$ RPS [IC 95%] | $p_{\text{raw}}$ | $p_{\text{Holm}}$ (RPS) | $\Delta$ LogLoss [IC 95%] | $p_{\text{raw}}$ | $p_{\text{Holm}}$ (LL) | Veredicto |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| `DC_Global − Poisson_Indep` | `-0.00035` `[-0.00584, +0.00533]` | 0.906 | 1.000 | `-0.00017` `[-0.01917, +0.01803]` | 0.954 | 1.000 | Sin diferencia |
| `DC_PerLeague − Poisson_Indep` | `+0.00043` `[-0.00308, +0.00418]` | 0.831 | 1.000 | `+0.00399` `[-0.01061, +0.01909]` | 0.570 | 1.000 | Sin diferencia |
| `DC_PerLeague − DC_Global` | `+0.00078` `[-0.00370, +0.00529]` | 0.723 | 1.000 | `+0.00417` `[-0.01034, +0.01875]` | 0.618 | 1.000 | Sin diferencia |
| `DC_Global − Poisson_TimeDecay` (efecto puro $\rho$) | `+0.00001` `[-0.00022, +0.00024]` | 0.949 | 1.000 | `+0.00032` `[-0.00183, +0.00254]` | 0.773 | 1.000 | Efecto nulo |
| `Poisson_Indep − M3b_Market_Shin` | `+0.02453` `[+0.00538, +0.04532]` | 0.018 | 0.090 | `+0.13145` `[+0.03915, +0.24026]` | 0.003 | **0.018** | **Peor que mercado** |
| `DC_Global − M3b_Market_Shin` | `+0.02418` `[+0.00469, +0.04311]` | 0.007 | **0.049** | `+0.13127` `[+0.03971, +0.23904]` | 0.001 | **0.007** | **Peor que mercado** |
| `DC_PerLeague − M3b_Market_Shin` | `+0.02496` `[+0.00599, +0.04604]` | 0.009 | 0.054 | `+0.13544` `[+0.04970, +0.24287]` | 0.003 | **0.018** | **Peor que mercado** |

### 5.2 Solo Ligas Domésticas Nativas ($n = 120$, excluyendo Fallback UCL)

| Comparación (A − B) | $\Delta$ RPS [IC 95%] | $p_{\text{raw}}$ | $\Delta$ LogLoss | $p_{\text{raw}}$ |
| :--- | :---: | :---: | :---: | :---: |
| `DC_Global − Poisson_Indep` | `+0.00043` `[-0.00545, +0.00720]` | 0.884 | `+0.00361` | 0.740 |
| `DC_PerLeague − Poisson_Indep` | `+0.00133` `[-0.00271, +0.00562]` | 0.513 | `+0.00840` | 0.301 |
| `DC_Global − M3b_Market_Shin` | `+0.00446` `[-0.01099, +0.01981]` | 0.547 | `+0.02474` | 0.381 |
| `DC_PerLeague − M3b_Market_Shin` | `+0.00537` `[-0.00980, +0.02114]` | 0.487 | `+0.02953` | 0.262 |

---

## 6. Calibración por Resultado, Ligas y Rangos de Probabilidad (`n = 138`)

### 6.1 Calibración marginal 1X2 (predicho vs observado)
- Observado en OOS (`n = 138`): **Local `42.03%` | Empate `26.81%` | Visitante `31.16%`**.
- `Modelo_A_Poisson_Independent`: Local `45.67%` (`+3.65pp`) | Empate `21.74%` (`-5.07pp`) | Visitante `32.58%` (`+1.42pp`).
- `Modelo_B_DixonColes_Global`: Local `45.60%` (`+3.57pp`) | Empate `21.25%` (`-5.56pp`) | Visitante `33.15%` (`+1.99pp`).
- `Modelo_C_DixonColes_PerLeague`: Local `45.11%` (`+3.08pp`) | Empate `22.02%` (`-4.79pp`) | Visitante `32.87%` (`+1.71pp`).
- **`M3b_Market_Shin`**: Local `44.12%` (`+2.09pp`) | Empate `22.53%` (`-4.28pp`) | Visitante `33.36%` (`+2.20pp`) — menor sesgo en Local y Empate.

### 6.2 Desglose OOS por Liga (misma muestra con cuotas 1X2)

| Liga | $n$ (cuotas) | Modo Modelo C | `Poisson` RPS | `DC_Global` RPS | `DC_PerLeague` RPS | `M3b_Market_Shin` RPS | $\Delta$ RPS `DC_G − Pois` ($p$) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Premier League** | 40 | Nativo | **0.17831** | 0.18328 | 0.17899 | 0.20654 | `+0.00497` ($p=0.500$) |
| **LaLiga** | 32 | Nativo | 0.21362 | 0.21424 | 0.21621 | **0.20224** | `+0.00044` ($p=0.947$) |
| **Serie A** | 30 | Nativo | 0.17949 | 0.17708 | 0.18020 | **0.14894** | `-0.00327` ($p=0.482$) |
| **Bundesliga** | 18 | Nativo | 0.22529 | 0.22005 | 0.22690 | **0.20684** | `-0.00485` ($p=0.315$) |
| **UEFA Champions League** | 18 | **Fallback** | 0.31828 | 0.31269 | 0.31269 | **0.15710** | `-0.00558` ($p=0.024$) |

### 6.3 Desglose por fuerza del favorito (`M3b_Market_Shin`, $n = 138$)
- **Equilibrados (`<45%`, $n = 25$):** `DC_Global` `0.20193` vs `M3b_Market_Shin` `0.23062`.
- **Favorito moderado (`45–59%`, $n = 63$):** `M3b_Market_Shin` **`0.20681`** supera ampliamente a `Poisson` (`0.24902`) y `DC_Global` (`0.25136`).
- **Favorito fuerte (`>=60%`, $n = 50$):** `M3b_Market_Shin` **`0.13916`** supera claramente a `DC_Global` (`0.16410`) y `DC_PerLeague` (`0.16611`).

---

## 7. Tabla de Parámetros Estimados y Análisis de Estabilidad

### 7.1 Parámetros estimados al corte `2026-12-05` (convergencia y multi-start)

| Competición | $n$ | Equipos | Part/Eq | $\hat{\rho}$ | $\hat{\xi}$ ($\text{día}^{-1}$) | $\hat{\gamma}$ | Log-Lik | $\Delta \text{LL}$ vs Poisson | Convergencia | Multi-start riesgo | Fallback |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **GLOBAL POOLED** | 789 | 126 | 12.52 | `+0.00419` | `0.0050` | — | `-1496.83` | `+0.0016` | Sí | No (spread `6e-6`) | No |
| **Premier League** | 210 | 23 | 18.26 | `-0.07556` | `0.0010` | `0.2914` | `-520.61` | `+0.2409` | Sí | No (spread `9e-6`) | No (Nativo) |
| **LaLiga** | 182 | 23 | 15.83 | `-0.11551` | `0.0075` | `0.1379` | `-282.60` | `+0.3356` | Sí | No (spread `2e-6`) | No (Nativo) |
| **Bundesliga** | 136 | 21 | 12.95 | `-0.02250` | `0.0000` | `0.4006` | `-418.03` | `+0.0112` | Sí | No (spread `1e-5`) | No (Nativo) |
| **Serie A** | 171 | 23 | 14.87 | `+0.08460` | `0.0000` | `0.1037` | `-471.96` | `+0.1965` | Sí | No (spread `9e-6`) | No (Nativo) |
| **UEFA Champions League** | 90 | 36 | 5.00 | `+0.00419` | `0.0050` | `0.2938` | `-204.90` | `0.0000` | Sí | No | **Sí (`GLOBAL`)** |

*Nota estadística:* en ninguna liga el estadístico de razón de verosimilitudes $2\Delta\text{LL}$ alcanza el umbral $\chi^2_{1, 0.95} = 3.84$ (máximo en LaLiga: $2 \times 0.3356 = 0.67$), confirmando que $\rho$ no difiere significativamente de cero en muestras de 136–210 partidos.

### 7.2 Sensibilidad de $\hat{\rho}$ por ventana histórica
- **Premier League:** `-0.1000` (60d, $n=80$) $\to$ `-0.0405` (120d, $n=130$) $\to$ `-0.0690` (Completa, $n=210$) — signo negativo consistente, amplitud variable.
- **LaLiga:** `-0.3500` (**límite de frontera** en 60d, $n=73$) $\to$ `-0.1670` (120d, $n=142$) $\to$ `-0.1014` (Completa, $n=182$).
- **Bundesliga:** `+0.0864` (60d, $n=64$) $\to$ `-0.0053` (120d, $n=100$) $\to$ `-0.0164` (Completa, $n=136$) — **inversión de signo**.
- **Serie A:** `+0.1077` (60d, $n=81$) $\to$ `+0.0811` (120d, $n=131$) $\to$ `+0.0825` (Completa, $n=171$) — **signo positivo persistente** (contrario al supuesto clásico $\rho < 0$).
- **UEFA Champions League (sin fallback):** satura el límite `+0.3500` en las tres ventanas — evidencia empírica de que el umbral de fallback (`minMatches = 100, minAvgMatchesPerTeam = 10`) evitó un sobreajuste severo.

### 7.3 Sensibilidad de $\xi$ precuencial y regularización `ridgeLambda` (solo Validation, $n = 164$)
- **Grilla precuencial de $\xi_{\text{global}}$:** mínimo claro y suave en $\xi = 0.005\ \text{día}^{-1}$ (vida media `138.6` días): Score LogLik `-623.21` ($\xi=0$) $\to$ **`-620.57`** ($\xi=0.005$) $\to$ `-625.86` ($\xi=0.02$); 1X2 LogLoss `1.1133` $\to$ **`1.1068`** $\to$ `1.1360`.
- **Sensibilidad de `ridgeLambda` en Validation (`n = 164`):** `0.00` (RPS `0.2431`, LL `1.1329`) $\to$ `0.05` (`0.2378`, `1.0893`) $\to$ `0.10` (`0.2348`, `1.0521`) $\to$ `0.25` (`0.2304`, `1.0144`). El shrinkage L2 fuerte sobre fuerzas de equipo tuvo un impacto mucho mayor que $\rho$ (hallazgo relevante para investigar en C5, sin haber sido optimizado sobre Test/Holdout).

---

## 8. Verificación de Tests e Integridad

- **Suite C4 (`engine/experimental/test_c4_dixon_coles.js`):** **14 PASS | 0 FAIL** (incluyendo $\tau$, conservación marginal, equivalencia exacta con Poisson en $\rho=0$, recuperación MLE sintética, límites de $\rho$, decaimiento exponencial $\xi$, convergencia y detección de fallo L-BFGS, fallback por liga, guarda anti-leakage, determinismo, datos sucios/duplicados y consistencia de reporte).
- **Regresión completa (Fase A + C1 + C2 + C3 + C4):** **50 PASS | 0 FAIL**.
- **Integridad histórica:** `116/116` hashes SHA-256 intactos, `0` alterados, `0` archivos modificados fuera de `engine/experimental/`.

---

## 9. Decisión Final C4 (Respuestas Expresas a los 7 Puntos)

1. **¿Dixon-Coles mejora al Poisson independiente?**
   **No de forma robusta ni atribuible a $\rho$.** En OOS total (`n = 150`), `DC_Global` logra una mejora puntual ínfima (`-0.00083` RPS) que proviene 100% del decaimiento temporal $\xi = 0.005$ (el efecto puro de $\rho$ es `+0.00001` RPS, $p = 0.949$). En las 4 ligas domésticas nativas con cuotas (`n = 120`), tanto `DC_Global` (`+0.00043` RPS) como `DC_PerLeague` (`+0.00133` RPS) rinden ligeramente **peor** que `Poisson_Independent`.
2. **¿Dixon-Coles mejora a `M3b_Market_Shin`?**
   **No.** `M3b_Market_Shin` supera a todas las variantes de Dixon-Coles en RPS, Multiclass Log Loss y Multiclass Brier tanto en el conjunto total (`n = 138`: RPS `0.18661` vs `0.21079`, LogLoss `0.95337` vs `1.08464`) como en el subconjunto doméstico nativo (`n = 120`: RPS `0.19104` vs `0.19550`, LogLoss `0.97281` vs `0.99754`).
3. **¿La mejora es estadísticamente significativa?**
   **No.** Ninguna variante de Dixon-Coles logra significancia estadística frente a `Poisson_Independent` ($p_{\text{raw}} \in [0.51, 0.95]$, $p_{\text{Holm}} = 1.000$). Por el contrario, en `n = 138` la **degradación** frente a `M3b_Market_Shin` sí es estadísticamente significativa tras Holm-Bonferroni (`DC_Global`: $p_{\text{Holm}} = 0.049$ en RPS y $p_{\text{Holm}} = 0.007$ en LogLoss).
4. **¿Los parámetros $\rho$ y $\xi$ son estables por liga?**
   **No.** $\hat{\rho}$ cambia de signo entre ligas (`-0.076` PL, `-0.116` LaLiga, `-0.022` Bundesliga, `+0.085` Serie A) e incluso invierte signo entre ventanas en Bundesliga y toca la frontera `-0.35` en LaLiga 60d. $\hat{\xi}_L$ también oscila entre `0` (Bundesliga, Serie A) y `0.0075` (LaLiga). Solo $\xi_{\text{global}} = 0.005$ mostró una curva precuencial suave y coherente.
5. **¿Qué ligas muestran resultados positivos y negativos?**
   - **Positivos puntuales (no significativos) de `DC_Global` vs `Poisson`:** Serie A (`-0.00327` RPS, $p=0.482$), Bundesliga (`-0.00485`, $p=0.315$) y UEFA Champions League vía fallback (`-0.00558`, $p=0.024$, aunque pésimo frente al mercado `0.3127` vs `0.1571`).
   - **Negativos (degradación) frente a `Poisson`:** Premier League (`+0.00497` `DC_Global`, `+0.00068` `DC_PerLeague`), LaLiga (`+0.00044` `DC_Global`, `+0.00202` `DC_PerLeague`), y **`DC_PerLeague` empeora frente a `Poisson` en las 4 ligas domésticas**.
   - **Frente a `M3b_Market_Shin`:** únicamente Premier League (`n = 40`) mostró mejor RPS puntual que el mercado (`0.183` vs `0.207`); LaLiga, Bundesliga, Serie A y UCL fueron peores que el mercado.
6. **¿Existe suficiente evidencia para continuar?**
   **No para promover Dixon-Coles puro ni estimación de $\rho$ por liga.** Sí existe base metodológica clara para avanzar (previa autorización) a **Subfase C5 (Walk-Forward Validation unificada)** evaluando la combinación de **priors de mercado (`M3b_Market_Shin`) + regularización fuerte (`ridgeLambda` / Empirical Bayes) + señal xG/tiros**, descartando el uso de Dixon-Coles puro de solo goles como predictor 1X2 independiente.
7. **¿Qué limitaciones impiden una conclusión definitiva sobre $\rho$?**
   - Tamaño muestral OOS (`n = 138` con cuotas, `n = 150` totales) insuficiente para resolver efectos pequeños de $\rho$ de orden `0.001–0.003` RPS (el IC 95% tiene semiancho `~0.0055`).
   - Historial por liga de 136–210 partidos (~0.5–0.7 temporadas) con alta varianza en la cola de 4 marcadores bajos.
   - Ausencia de covariables clave del fútbol moderno (xG, lesiones, alineaciones confirmadas y rotación europea) que el mercado ya descuenta en las cuotas.

### Clasificación Oficial: **`INCONCLUSIVE`**
*(Evidencia insuficiente e inestable para demostrar mejora de Dixon-Coles sobre Poisson independiente; y explícitamente **`REJECTED`** como reemplazo standalone o competidor directo de `M3b_Market_Shin`.)*
