[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/catballdev/catballdev_btc-race-24h/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/catballdev/catballdev_btc-race-24h/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

# BTC Race 24h Paper Trading Bot

A trend-following bot with volatility-aware sizing and strict risk control for 24-hour BTC trading competition.

## Strategy

### Indicators
- **EMA(8) / EMA(21)**: Fast and slow exponential moving averages for trend detection
- **RSI(14)**: Relative Strength Index for momentum confirmation
- **ATR(14)**: Average True Range for volatility-adjusted position sizing

### Entry Conditions
1. EMA cross: Fast EMA crosses above slow EMA (currGap > 0 && prevGap <= 0)
2. RSI: Between 30 and 80 to avoid trending into overbought/oversold extremes  
3. Minimum EMA gap: At least 100 price units for trend strength
4. No position held and past cooldown period

### Exit Conditions (checked in order)
1. **Trailing Stop**: 3% below best price after holding 10 bars
2. **Stop Loss**: 5% below entry price
3. **Take Profit**: 5% above entry price
4. **Time Exit**: After maximum 120 bars (2 hours)

### Position Sizing
- Base: $150 USDC per trade
- Volatility adjusted: Reduced when ATR/price ratio is high
- Minimum: $100 USDC equivalent
- Maximum: 90% of available cash

## Risk Controls
- Max open positions: 1
- Max orders per bar: 16
- Max slippage: 100 bps
- Max holding time: 120 bars

## Build & Run
```bash
# Grade locally
node --import fix-cli-fetch.mjs cli/makefun.mjs grade-local
```

## License
MIT License - see LICENSE file for details.