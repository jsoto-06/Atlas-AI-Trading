/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface RiskManagerAnalystOutput {
  simbolo: string;
  temporalidad: string;
  timestamp: number;
  
  // Contratos y tipos estrictos de TypeScript para la salida del Risk Manager
  safe_to_operate: boolean; // Si pasa todos los filtros de seguridad deterministas
  max_position_size: number; // Tamaño máximo de la posición calculada en unidades del activo o USD
  calculated_stop_loss: number; // Nivel de precio exacto para el Stop Loss
  calculated_take_profit: number; // Nivel de precio exacto para el Take Profit
  trailing_stop_activation: number; // Nivel de activación del Trailing Stop
  kelly_fraction: number; // Fracción de Kelly recomendada (e.g. Half-Kelly)
  risk_reward_ratio: number; // Ratio riesgo/beneficio (mínimo 1:2)
  rejection_reason: string | null; // Razón de rechazo exacta si safe_to_operate es false
  justificacionConsolidada: string; // Explicación de las operaciones y cálculos en castellano
  dataSource?: 'REAL_TIME_VERIFIED' | 'UNAVAILABLE';
  atr_value?: number;
  protection_method?: 'ATR_DYNAMIC' | 'FIXED_RISK_RATIO' | 'MANUAL';
  sizing_mode?: 'INITIAL_BOOTSTRAP' | 'EMPIRICAL_QUARTER_KELLY' | 'KELLY_REVIEW_REQUIRED';
  cohort_id?: string;
  capital_integrity_ok?: boolean;
  bootstrap_details?: {
    risk_budget_usd: number;
    effective_loss_rate: number;
    expected_fee_usd: number;
    expected_slippage_reserve_usd: number;
    net_risk_reward_ratio: number;
  };
  partial_tp_1r?: number;
  partial_tp_2r?: number;
  breakeven_sl_price?: number;
  session_multiplier?: number;
  confluence_details?: {
    f1_htf_ok: boolean;
    f2_adx_ok: boolean;
    f3_orderflow_ok: boolean;
    f6_net_target_ok: boolean;
    f7_session_multiplier: number;
    reasons: string[];
  };
  metadata?: import('../../providers/types.ts').MarketDataMetadata;
}
