import os, json, glob
import numpy as np
import pandas as pd
import xgboost as xgb
import lightgbm as lgb
from sklearn.metrics import accuracy_score, roc_auc_score
import joblib
from datetime import datetime

print("="*60)
print("🚀 ML v2 학습 시작 (실데이터 기반)")
print("="*60)

# ─── 1. 데이터 로드 ───
print("\n[1] 데이터 로드")

def load_upbit_5m():
    """업비트 5분봉 1년치 (30종목)"""
    dfs = {}
    for f in glob.glob('/root/ev-research/candles-5m-1y/KRW-*.json'):
        sym = os.path.basename(f).replace('KRW-','').replace('.json','')
        try:
            with open(f) as fp:
                data = json.load(fp)
            if not data or len(data) < 10000: continue
            df = pd.DataFrame(data)
            df['symbol'] = sym
            df['market'] = 'UPBIT'
            # volume=0 제거
            df = df[df['volume'] > 0].reset_index(drop=True)
            if len(df) >= 10000:
                dfs[f'UPBIT_{sym}'] = df
        except: pass
    return dfs

def load_bitget_1h():
    """비트겟 1시간봉 1년치 (13종목)"""
    dfs = {}
    for f in glob.glob('/root/seungjae20260713/.cache/klines/*_1H_365d.json'):
        sym = os.path.basename(f).replace('_1H_365d.json','')
        try:
            with open(f) as fp:
                data = json.load(fp)
            if not data or len(data) < 5000: continue
            df = pd.DataFrame(data)
            df['symbol'] = sym
            df['market'] = 'FUTURES'
            df = df[df['volume'] > 0].reset_index(drop=True)
            if len(df) >= 5000:
                dfs[f'FUTURES_{sym}'] = df
        except: pass
    return dfs

upbit_data = load_upbit_5m()
bitget_data = load_bitget_1h()
print(f"  업비트 5m: {len(upbit_data)}종목")
print(f"  비트겟 1H: {len(bitget_data)}종목")

# ─── 2. 피처 엔지니어링 ───
print("\n[2] 피처 엔지니어링")

def calc_features(df):
    c = df['close'].values.astype(float)
    h = df['high'].values.astype(float)
    l = df['low'].values.astype(float)
    v = df['volume'].values.astype(float)
    
    s = pd.Series(c)
    h_s = pd.Series(h)
    l_s = pd.Series(l)
    v_s = pd.Series(v)
    
    # RSI (Wilder's smoothing)
    delta = s.diff()
    gain = delta.clip(lower=0).ewm(alpha=1/14, adjust=False).mean()
    loss = (-delta.clip(upper=0)).ewm(alpha=1/14, adjust=False).mean()
    rsi = 100 - 100 / (1 + gain / (loss + 1e-9))
    
    # MACD
    ema12 = s.ewm(span=12, adjust=False).mean()
    ema26 = s.ewm(span=26, adjust=False).mean()
    macd = (ema12 - ema26) / c
    macd_signal = macd.ewm(span=9, adjust=False).mean()
    macd_hist = macd - macd_signal
    
    # EMA 기울기
    ema20 = s.ewm(span=20, adjust=False).mean()
    ema50 = s.ewm(span=50, adjust=False).mean()
    ema_slope = (ema20 - ema20.shift(5)) / (c + 1e-9)
    
    # 볼린저밴드 위치
    std20 = s.rolling(20).std()
    ma20 = s.rolling(20).mean()
    bb_pos = (c - (ma20 - 2*std20)) / (4*std20 + 1e-9)
    bb_width = (4*std20) / (ma20 + 1e-9)
    
    # 거래량 비율
    vol_avg = v_s.rolling(20).mean()
    vol_ratio = v / (vol_avg + 1e-9)
    
    # ATR
    tr = pd.concat([h_s - l_s, (h_s - s.shift()).abs(), (l_s - s.shift()).abs()], axis=1).max(axis=1)
    atr = tr.rolling(14).mean() / (c + 1e-9)
    
    # 수익률
    ret_1 = s.pct_change(1)
    ret_5 = s.pct_change(5)
    ret_20 = s.pct_change(20)
    
    # 캔들 패턴
    upper_wick = (h_s - pd.concat([s, s.shift()], axis=1).max(axis=1)) / (c + 1e-9)
    lower_wick = (pd.concat([s, s.shift()], axis=1).min(axis=1) - l_s) / (c + 1e-9)
    body = (s - s.shift()).abs() / (c + 1e-9)
    
    # 가격-이평선
    pma20 = c / (ma20 + 1e-9) - 1
    pma50 = c / (ema50 + 1e-9) - 1
    
    feats = np.column_stack([
        rsi.values/100, macd.values, macd_hist.values, ema_slope.values,
        bb_pos.values, bb_width.values, vol_ratio.values.clip(0,5),
        atr.values.clip(0, 0.1), ret_1.values.clip(-0.1, 0.1),
        ret_5.values.clip(-0.2, 0.2), ret_20.values.clip(-0.5, 0.5),
        upper_wick.values.clip(0, 0.1), lower_wick.values.clip(0, 0.1),
        body.values.clip(0, 0.1), pma20.values.clip(-0.5, 0.5), pma50.values.clip(-0.5, 0.5)
    ])
    return feats

# Triple-Barrier 라벨
def triple_barrier_labels(c, tp=0.02, sl=0.01, max_bars=24):
    """상단 +2% 먼저 닿으면 1, 하단 -1% 먼저 닿으면 0, 시간 만료 0"""
    n = len(c)
    labels = np.zeros(n, dtype=np.int8)
    for i in range(n - max_bars):
        entry = c[i]
        upper = entry * (1 + tp)
        lower = entry * (1 - sl)
        window = c[i+1:i+max_bars+1]
        hit_upper = np.argmax(window >= upper) if (window >= upper).any() else -1
        hit_lower = np.argmax(window <= lower) if (window <= lower).any() else -1
        if hit_upper >= 0 and (hit_lower < 0 or hit_upper <= hit_lower):
            labels[i] = 1
    return labels

# ─── 3. 종목별 피처+라벨 ───
print("\n[3] 피처+라벨 생성")
all_data = []

for name, df in {**upbit_data, **bitget_data}.items():
    if len(df) < 1000: continue
    try:
        X = calc_features(df)
        y = triple_barrier_labels(df['close'].values)
        # NaN/inf 정리
        mask = ~np.isnan(X).any(axis=1) & ~np.isinf(X).any(axis=1) & np.arange(len(X)) < len(X) - 24
        X_clean = X[mask]
        y_clean = y[mask]
        if len(X_clean) < 500: continue
        all_data.append({
            'name': name, 'X': X_clean.astype(np.float32), 'y': y_clean,
            'market': 'UPBIT' if name.startswith('UPBIT') else 'FUTURES'
        })
        print(f"  {name}: {len(X_clean):,} samples (양성률 {y_clean.mean()*100:.1f}%)")
    except Exception as e:
        print(f"  {name}: 에러 {e}")

print(f"\n✅ 총 {len(all_data)}종목, {sum(len(d['X']) for d in all_data):,} 샘플")

# ─── 4. Walk-Forward 검증 (종목별 시간순) ───
print("\n[4] Walk-Forward 학습 (종목별 시간순 split)")

results = []
for d in all_data:
    X, y = d['X'], d['y']
    split = int(len(X) * 0.8)
    X_tr, X_te = X[:split], X[split:]
    y_tr, y_te = y[:split], y[split:]
    
    if y_tr.sum() < 50 or y_te.sum() < 10:
        continue
    
    try:
        # XGBoost + LightGBM 앙상블
        xgb_m = xgb.XGBClassifier(
            n_estimators=200, max_depth=5, learning_rate=0.05,
            scale_pos_weight=(y_tr==0).sum()/max((y_tr==1).sum(),1),
            random_state=42, n_jobs=4, eval_metric='logloss'
        )
        lgb_m = lgb.LGBMClassifier(
            n_estimators=200, max_depth=5, learning_rate=0.05,
            class_weight='balanced', random_state=42, n_jobs=4, verbose=-1
        )
        xgb_m.fit(X_tr, y_tr)
        lgb_m.fit(X_tr, y_tr)
        
        # 앙상블 예측
        prob = (xgb_m.predict_proba(X_te)[:,1] + lgb_m.predict_proba(X_te)[:,1]) / 2
        pred = (prob > 0.5).astype(int)
        
        acc = accuracy_score(y_te, pred)
        auc = roc_auc_score(y_te, prob) if y_te.sum() > 0 and (1-y_te).sum() > 0 else 0.5
        brier = np.mean((prob - y_te)**2)
        
        results.append({
            'name': d['name'], 'market': d['market'],
            'n_test': len(y_te), 'acc': acc, 'auc': auc, 'brier': brier,
            'pos_rate': y_te.mean()
        })
        print(f"  {d['name']}: acc={acc:.3f} auc={auc:.3f} brier={brier:.4f}")
    except Exception as e:
        print(f"  {d['name']}: 학습 실패 {e}")

# ─── 5. 종합 평가 ───
print("\n" + "="*60)
print("📊 종합 평가")
print("="*60)

rdf = pd.DataFrame(results)
if len(rdf) == 0:
    print("❌ 결과 없음")
else:
    print(f"총 평가 종목: {len(rdf)}")
    print(f"평균 정확도: {rdf['acc'].mean()*100:.2f}%")
    print(f"평균 AUC:    {rdf['auc'].mean():.3f}")
    print(f"평균 Brier:  {rdf['brier'].mean():.4f}  {'✅ 통과' if rdf['brier'].mean() < 0.20 else '❌ 미달'}")
    print()
    
    if rdf['brier'].mean() < 0.20:
        print("🏆 판정: Brier < 0.20 통과! 프로덕션 배포 가능")
        # 전체 데이터로 최종 모델 학습
        print("\n[5] 최종 모델 학습 (전체 데이터)")
        X_all = np.vstack([d['X'] for d in all_data])
        y_all = np.concatenate([d['y'] for d in all_data])
        
        final_xgb = xgb.XGBClassifier(
            n_estimators=300, max_depth=5, learning_rate=0.05,
            scale_pos_weight=(y_all==0).sum()/max((y_all==1).sum(),1),
            random_state=42, n_jobs=4, eval_metric='logloss'
        )
        final_lgb = lgb.LGBMClassifier(
            n_estimators=300, max_depth=5, learning_rate=0.05,
            class_weight='balanced', random_state=42, n_jobs=4, verbose=-1
        )
        final_xgb.fit(X_all, y_all)
        final_lgb.fit(X_all, y_all)
        
        joblib.dump(final_xgb, 'model_xgb_v2.pkl')
        joblib.dump(final_lgb, 'model_lgb_v2.pkl')
        print("✅ model_xgb_v2.pkl, model_lgb_v2.pkl 저장 완료")
        
        with open('train_v2_meta.json', 'w') as f:
            json.dump({
                'trained_at': datetime.now().isoformat(),
                'n_samples': int(len(X_all)),
                'n_symbols': len(all_data),
                'features': 16,
                'brier_avg': float(rdf['brier'].mean()),
                'auc_avg': float(rdf['auc'].mean()),
                'acc_avg': float(rdf['acc'].mean()),
                'per_symbol': results
            }, f, indent=2)
        print("✅ train_v2_meta.json 저장 완료")
    else:
        print("⚠️ Brier 미달 - 하이퍼파라미터 조정 필요")

print("\n" + "="*60)
