/**
 * Real-data vending machine lineup analytics & sales simulator.
 */

const CATEGORY_COLORS = {
  "お茶": "#429b4f",
  "水": "#2e96dc",
  "コーヒー": "#8b5a34",
  "炭酸": "#e03e3e",
  "スポーツ": "#0d74c6",
  "果汁": "#f08a24",
  "紅茶": "#b67e4f",
  "乳性": "#56a0e5",
  "エナジー": "#74c220",
  "スープ・甘味": "#d89c24",
  "機能性": "#06b6d4",
};

export function analyzeMachine(slotsByTier, drinksById) {
  const allSlots = [
    ...slotsByTier.top,
    ...slotsByTier.middle,
    ...slotsByTier.bottom,
  ].filter((s) => s && s.drinkId && drinksById[s.drinkId]);

  const totalSlots = allSlots.length;
  if (totalSlots === 0) {
    return null;
  }

  const categoryCounts = {};
  const makerCounts = {};
  let sugarFreeCount = 0;
  let hotCount = 0;
  let coldCount = 0;
  let priceSum = 0;
  let popularitySum = 0;
  let estimatedMonthlyRevenue = 0;

  // Estimate realistic daily vends per slot based on real Japanese vending averages
  // (~25–45 bottles/day for a good urban 42-slot machine, ~120,000–220,000 yen/month)
  const tierFactor = { top: 1.05, middle: 1.18, bottom: 0.96 };

  for (const slot of allSlots) {
    const d = drinksById[slot.drinkId];
    categoryCounts[d.category] = (categoryCounts[d.category] || 0) + 1;
    makerCounts[d.manufacturer] = (makerCounts[d.manufacturer] || 0) + 1;
    if (d.sugar_free) sugarFreeCount += 1;
    if (slot.temp === "HOT") hotCount += 1;
    else coldCount += 1;
    priceSum += d.price_yen;
    popularitySum += d.popularity_score;

    const popNorm = (d.popularity_score - 80) / 20; // ~0.4 to 0.95
    const dailyVendsPerLane = (0.68 + popNorm * 0.58) * (tierFactor[slot.tier] || 1);
    estimatedMonthlyRevenue += dailyVendsPerLane * 30 * d.price_yen;
  }

  const avgPrice = Math.round(priceSum / totalSlots);
  const avgPopularity = Math.round((popularitySum / totalSlots) * 10) / 10;
  const sugarFreePct = Math.round((sugarFreeCount / totalSlots) * 100);
  const hotPct = Math.round((hotCount / totalSlots) * 100);

  const categories = Object.entries(categoryCounts)
    .map(([name, count]) => ({
      name,
      count,
      pct: Math.round((count / totalSlots) * 100),
      color: CATEGORY_COLORS[name] || "#64748b",
    }))
    .sort((a, b) => b.count - a.count);

  const makers = Object.entries(makerCounts)
    .map(([name, count]) => ({
      name,
      count,
      pct: Math.round((count / totalSlots) * 100),
    }))
    .sort((a, b) => b.count - a.count);

  // Determine personality archetype based on user's actual choices
  const topMaker = makers[0];
  const cocaCount = makerCounts["日本コカ・コーラ"] || 0;
  const suntoryCount = makerCounts["サントリー"] || 0;
  const asahiCount = makerCounts["アサヒ飲料"] || 0;
  const itoenCount = makerCounts["伊藤園"] || 0;

  let archetype = {
    title: "都市型ゴールデン王道マシン",
    desc: "水・お茶・コーヒー・炭酸が理想比率で揃った、駅やオフィス街で高稼働間違いなしの完成度。",
  };

  if (topMaker && topMaker.count >= 16) {
    archetype = {
      title: `${topMaker.name}推し・特化カスタム機`,
      desc: `全42枠のうち${topMaker.count}枠を${topMaker.name}が占拠！メーカー愛あふれる統一感抜群の自販機。`,
    };
  } else if (sugarFreePct >= 50) {
    archetype = {
      title: "健康志向・オフィス無糖特化マシン",
      desc: `無糖比率${sugarFreePct}%！令和の最新トレンド「無糖・止渇ニーズ」を完璧に捉えたビジネス街最強構成。`,
    };
  } else if (avgPopularity >= 94.6) {
    archetype = {
      title: "売上モンスター・絶対王者マシン",
      desc: "各カテゴリーのシェアNo.1クラスを総なめにした、死に筋ゼロの超ハイスペック売れ筋ラインナップ。",
    };
  } else if (hotCount >= 8) {
    archetype = {
      title: "秋冬あったか・癒やし重視マシン",
      desc: `下段にHOT ${hotCount}枠を配備！寒い朝夕の通勤・通学客を確実に呼び込むぬくもり仕様。`,
    };
  } else if (avgPrice >= 175) {
    archetype = {
      title: "高単価プレミアム・収益重視マシン",
      desc: `平均単価¥${avgPrice}！特保やエナジー・ラテなど付加価値商品で月間売上を最大化する戦略機。`,
    };
  } else if (cocaCount > suntoryCount && asahiCount >= 6) {
    archetype = {
      title: "マルチブランド黄金バランス機",
      desc: "大手メーカー各社の看板商品だけをつまみ食いした、現実には存在しない夢のオールスター自販機！",
    };
  } else if (itoenCount >= 8) {
    archetype = {
      title: "茶匠・こだわり和風セレクト機",
      desc: "お茶＆こだわりブラックの層が厚い、通好みの落ち着きある実力派ラインナップ。",
    };
  }

  return {
    totalSlots,
    avgPrice,
    avgPopularity,
    sugarFreePct,
    hotCount,
    coldCount,
    hotPct,
    estimatedMonthlyRevenue: Math.round(estimatedMonthlyRevenue / 1000) * 1000,
    categories,
    makers,
    archetype,
  };
}
