import { vendingAudio } from "./audio.js";
import { analyzeMachine } from "./analytics.js";
import { VendingMachineView } from "./machine.js";

const STORAGE_KEY = "my_jihanki_studio_v2_200";

function getColumnsForOrder(orderInTier) {
  if (orderInTier <= 6) {
    const start = (orderInTier - 1) * 2;
    return [start, start + 1];
  }
  return [12 + (orderInTier - 7)];
}

const TIER_LABELS = {
  top: "上段",
  middle: "中段",
  bottom: "下段",
};

class VendingMakerApp {
  constructor() {
    this.db = null;
    this.state = {
      mode: "build", // "build" | "complete"
      currentStep: 0, // 0..23
      drawnPairs: {}, // matchupId -> [drinkIdA, drinkIdB]
      picks: {}, // matchupId -> chosen drinkId
      slotsByTier: {
        top: Array(14).fill(null),
        middle: Array(14).fill(null),
        bottom: Array(14).fill(null),
      },
      env: "day",
      bodyTheme: "white",
      machineName: "広告募集中",
      balance: 0,
      icReady: false,
      dispensedDrink: null,
      vendedHistory: [],
      activeTab: "buy",
      editMode: "rival", // "rival" (200-drink picker) | "swap" | "temp"
      swapSelection: null,
    };

    this.catalogCtx = {
      open: false,
      mode: "browse", // "browse" | "replace"
      targetMatchupId: null,
      targetTier: null,
      targetIndex: null,
      filter: "all",
      query: "",
    };

    this.machineView = new VendingMachineView({
      onSlotClick: (tier, idx) => this.handleSlotClick(tier, idx),
      onButtonPress: (tier, idx) => this.handlePushButton(tier, idx),
    });

    this.skippedByMatchup = {};
    this.toastTimer = null;
    this.resultModalOpen = false;
    this.resultShareAsset = null;
    this.resultSharePromise = null;
    this.resultRenderToken = 0;
    this.revenueAnimFrame = null;
  }

  async init() {
    this.bindUI();
    await this.loadDatabase();
    this.restoreSavedState();
    this.ensureDrawnPairs();
    this.renderAll();
  }

  async loadDatabase() {
    const isLocalHost =
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1";

    if (isLocalHost) {
      try {
        const res = await fetch("/api/drinks-db");
        if (res.ok) {
          this.db = await res.json();
        }
      } catch {}
    }

    if (!this.db) {
      const res = await fetch("data/drinks_db.json");
      this.db = await res.json();
      this.db.source = "json";
    }

    const totalCount = Object.keys(this.db.drinks || {}).length;
    const dbBadge = document.getElementById("dbBadge");
    if (dbBadge) {
      dbBadge.textContent =
        this.db.source === "sqlite"
          ? `SQLite 実売DB (${totalCount}種)`
          : `実売データDB (${totalCount}種)`;
    }
    const catBtnLabel = document.querySelector("#btnCatalog .btn-label");
    if (catBtnLabel) {
      catBtnLabel.textContent = `${totalCount}種図鑑`;
    }

    const footnote = document.getElementById("dataFootnote");
    if (footnote && this.db.meta?.sources) {
      footnote.textContent = `出典・参考データ：${this.db.meta.sources}（${this.db.meta.data_year}）`;
    }
  }

  /**
   * Draw a crisp 2-drink rival pair from a pool of drinks.
   * Prefers two different brands/manufacturers or distinct flavors, and avoids
   * repeating previously skipped/rejected drinks when possible.
   */
  drawPairFromIds(candidateIds, avoidPair = null) {
    const pool = candidateIds.filter((id) => this.db.drinks[id]);
    if (pool.length <= 2) return [pool[0], pool[1] || pool[0]];

    const shuffled = [...pool].sort(() => Math.random() - 0.5);

    let first = shuffled[0];
    if (avoidPair && shuffled.length >= 4) {
      const fresh = shuffled.filter((id) => !avoidPair.includes(id));
      if (fresh.length >= 2) {
        first = fresh[0];
      }
    }

    const d1 = this.db.drinks[first];
    const rest = shuffled.filter((id) => id !== first);
    const diffMaker = rest.filter(
      (id) =>
        this.db.drinks[id].manufacturer !== d1.manufacturer &&
        (!avoidPair || !avoidPair.includes(id))
    );
    const diffBrand = rest.filter(
      (id) =>
        this.db.drinks[id].brand !== d1.brand &&
        (!avoidPair || !avoidPair.includes(id))
    );
    const freshRest = rest.filter((id) => !avoidPair || !avoidPair.includes(id));

    const second =
      diffMaker[0] || diffBrand[0] || freshRest[0] || rest[0];
    return [first, second];
  }

  drawPairForMatchup(matchup, avoidPair = null, skippedSet = null) {
    const basePool = (matchup.pool_ids || [matchup.drink_a_id, matchup.drink_b_id]).filter(
      (id) => this.db.drinks[id]
    );

    if (skippedSet && skippedSet.size > 0) {
      // 1. Try unseen drinks from the same category pool first
      const unseenInPool = basePool.filter((id) => !skippedSet.has(id));
      if (unseenInPool.length >= 2) {
        return this.drawPairFromIds(unseenInPool, avoidPair);
      }

      // 2. If user skipped the whole category pool, broaden to unseen drinks in the same shelf tier
      const unseenInTier = Object.values(this.db.drinks)
        .filter((d) => d.tier === matchup.tier && !skippedSet.has(d.id))
        .map((d) => d.id);
      if (unseenInTier.length >= 2) {
        return this.drawPairFromIds(unseenInTier, avoidPair);
      }

      // 3. Exhausted all drinks in this tier: reset skipped history for this matchup
      skippedSet.clear();
    }

    return this.drawPairFromIds(basePool, avoidPair);
  }

  ensureDrawnPairs() {
    for (const m of this.db.matchups) {
      const existing = this.state.drawnPairs[m.id];
      if (
        !existing ||
        existing.length !== 2 ||
        !this.db.drinks[existing[0]] ||
        !this.db.drinks[existing[1]]
      ) {
        this.state.drawnPairs[m.id] = this.drawPairForMatchup(m);
      }
    }
  }

  restoreSavedState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved.env) this.setEnvironment(saved.env, false);
      if (saved.bodyTheme) this.setBodyTheme(saved.bodyTheme, false);
      if (saved.machineName && saved.machineName !== "俺の最強自販機 2026") {
        this.state.machineName = saved.machineName;
      }
      if (saved.drawnPairs && typeof saved.drawnPairs === "object") {
        this.state.drawnPairs = saved.drawnPairs;
      }
      if (saved.picks && typeof saved.picks === "object") {
        this.state.picks = saved.picks;
      }
      if (saved.slotsByTier && saved.mode === "complete") {
        this.state.slotsByTier = saved.slotsByTier;
        this.state.mode = "complete";
        this.state.currentStep = this.db.matchups.length;
      } else {
        this.rebuildSlotsFromPicks();
      }
    } catch {}
  }

  saveState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          mode: this.state.mode,
          drawnPairs: this.state.drawnPairs,
          picks: this.state.picks,
          slotsByTier: this.state.slotsByTier,
          env: this.state.env,
          bodyTheme: this.state.bodyTheme,
          machineName: this.state.machineName,
        })
      );
    } catch {}
  }

  rebuildSlotsFromPicks() {
    const slotsByTier = {
      top: Array(14).fill(null),
      middle: Array(14).fill(null),
      bottom: Array(14).fill(null),
    };
    let nextStep = 0;
    for (let idx = 0; idx < this.db.matchups.length; idx++) {
      const m = this.db.matchups[idx];
      const drinkId = this.state.picks[m.id];
      if (!drinkId || !this.db.drinks[drinkId]) break;
      const drink = this.db.drinks[drinkId];
      const cols = getColumnsForOrder(m.order_in_tier);
      for (const c of cols) {
        slotsByTier[m.tier][c] = {
          tier: m.tier,
          matchupId: m.id,
          drinkId,
          temp: drink.default_temp,
        };
      }
      nextStep = idx + 1;
    }
    this.state.slotsByTier = slotsByTier;
    this.state.currentStep = nextStep;
    this.state.mode = nextStep >= this.db.matchups.length ? "complete" : "build";
  }

  bindUI() {
    document.getElementById("btnEnvDay").addEventListener("click", () => this.setEnvironment("day", true));
    document.getElementById("btnEnvNight").addEventListener("click", () => this.setEnvironment("night", true));

    document.querySelectorAll(".swatch").forEach((el) => {
      el.addEventListener("click", () => this.setBodyTheme(el.dataset.body, true));
    });

    document.getElementById("btnCatalog").addEventListener("click", () => {
      this.openCatalogModal({ mode: "browse" });
    });

    const btnSound = document.getElementById("btnSound");
    btnSound.addEventListener("click", () => {
      const next = !vendingAudio.enabled;
      vendingAudio.setEnabled(next);
      btnSound.innerHTML = next
        ? `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07" /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" /></svg><span class="btn-label">効果音</span>`
        : `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><line x1="23" y1="9" x2="17" y2="15" /><line x1="17" y1="9" x2="23" y2="15" /></svg><span class="btn-label">ミュート</span>`;
    });

    document.getElementById("btnReset").addEventListener("click", () => this.resetAll());
    document.getElementById("btnShareReset").addEventListener("click", () => this.resetAll());

    document.getElementById("cardA").addEventListener("click", () => this.pickChoice("A"));
    document.getElementById("cardB").addEventListener("click", () => this.pickChoice("B"));

    document.getElementById("btnUndo").addEventListener("click", () => this.undoStep());
    document.getElementById("btnSkip").addEventListener("click", () => this.skipCurrentPair());
    document.getElementById("btnAutoFill").addEventListener("click", () => this.autoFillRemaining());

    window.addEventListener("keydown", (e) => {
      if (this.resultModalOpen) {
        if (e.key === "Escape") this.closeResultModal();
        return;
      }
      if (this.catalogCtx.open) {
        if (e.key === "Escape") this.closeCatalogModal();
        return;
      }
      if (this.state.mode !== "build") return;
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
      if (e.key === "ArrowLeft" || e.key.toLowerCase() === "a") {
        e.preventDefault();
        this.pickChoice("A");
      } else if (e.key === "ArrowRight" || e.key.toLowerCase() === "b") {
        e.preventDefault();
        this.pickChoice("B");
      } else if (e.key.toLowerCase() === "r" || e.key.toLowerCase() === "s") {
        e.preventDefault();
        this.skipCurrentPair();
      } else if (e.key === "Backspace" || (e.key.toLowerCase() === "z" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        this.undoStep();
      }
    });

    document.querySelectorAll(".side-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.state.activeTab = btn.dataset.tab;
        this.state.swapSelection = null;
        document.querySelectorAll(".side-tab").forEach((b) => b.classList.toggle("active", b === btn));
        document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === `pane-${btn.dataset.tab}`));
        this.renderAll();
      });
    });

    document.querySelectorAll(".money-btn[data-add]").forEach((btn) => {
      btn.addEventListener("click", () => this.insertMoney(Number(btn.dataset.add)));
    });
    document.getElementById("btnCoinSlot").addEventListener("click", () => this.insertMoney(100));
    document.getElementById("btnBillSlot").addEventListener("click", () => this.insertMoney(1000));
    document.getElementById("btnIcReader").addEventListener("click", () => this.toggleIcReady());
    document.getElementById("btnIcBuyMode").addEventListener("click", () => this.toggleIcReady());
    document.getElementById("btnReturnLever").addEventListener("click", () => this.returnChange());
    document.getElementById("btnReturnMoney").addEventListener("click", () => this.returnChange());

    document.getElementById("chuteFlap").addEventListener("click", () => {
      if (this.state.dispensedDrink) {
        this.openVendModal(this.state.dispensedDrink);
      } else if (this.state.mode === "complete") {
        this.showToast("お金を入れて光ったボタンを押すと、ここからドリンクが出てきます！");
      }
    });

    document.getElementById("btnCloseVendModal").addEventListener("click", () => this.closeVendModal());
    document.getElementById("vendModalBackdrop").addEventListener("click", () => this.closeVendModal());

    // Catalog modal events
    document.getElementById("btnCloseCatalog").addEventListener("click", () => this.closeCatalogModal());
    document.getElementById("catalogModalBackdrop").addEventListener("click", () => this.closeCatalogModal());
    document.getElementById("catalogSearch").addEventListener("input", (e) => {
      this.catalogCtx.query = e.target.value.trim().toLowerCase();
      this.renderCatalogGrid();
    });
    document.querySelectorAll("#catalogFilters .cat-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.catalogCtx.filter = btn.dataset.filter;
        document.querySelectorAll("#catalogFilters .cat-pill").forEach((b) =>
          b.classList.toggle("active", b === btn)
        );
        this.renderCatalogGrid();
      });
    });

    const nameInput = document.getElementById("inputMachineName");
    nameInput.addEventListener("input", () => {
      this.state.machineName = nameInput.value.trim() || "広告募集中";
      this.machineView.setMachineName(this.state.machineName);
      this.saveState();
    });
    document.getElementById("machineNameplate").addEventListener("click", () => {
      if (this.state.mode === "complete") {
        document.querySelector('.side-tab[data-tab="edit"]').click();
        nameInput.focus();
        nameInput.select();
      }
    });

    document.getElementById("btnSeasonWinter").addEventListener("click", () => this.applySeasonPreset("winter"));
    document.getElementById("btnSeasonSummer").addEventListener("click", () => this.applySeasonPreset("summer"));

    const hints = {
      rival: "左の自販機で任意のドリンクをクリックすると、同カテゴリ候補や全200種カタログから自由に差し替えられます。",
      swap: "同じ段の好きな2枠を順番にクリックすると、左右の配置を自由に入れ替えられます。",
      temp: "下段のHOT/COLD対応ドリンクをクリックすると、「あったか〜い」⇔「つめた〜い」を個別に切り替えられます。",
    };
    document.querySelectorAll(".edit-mode-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.state.editMode = btn.dataset.editmode;
        this.state.swapSelection = null;
        document.querySelectorAll(".edit-mode-btn").forEach((b) => b.classList.toggle("active", b === btn));
        document.getElementById("editModeHint").textContent = hints[this.state.editMode];
        this.renderAll();
      });
    });

    document.getElementById("btnExportPng").addEventListener("click", async () => {
      const analysis = analyzeMachine(this.state.slotsByTier, this.db.drinks);
      this.showToast("高解像度ポスターを生成中...");
      const dataUrl = await this.machineView.exportPosterPng(
        {
          slotsByTier: this.state.slotsByTier,
          drinksById: this.db.drinks,
          bodyTheme: this.state.bodyTheme,
          machineName: this.state.machineName,
        },
        analysis
      );
      this.downloadDataUrl(dataUrl, `my-jihanki-${Date.now()}.png`);
      this.showToast("自販機ポスター（PNG）を保存しました！");
    });

    // Completion Result & X Share Modal triggers & controls
    const reopenResult = () => {
      if (this.state.mode === "complete") {
        this.openResultModal({ animateCountUp: false });
      }
    };
    document.getElementById("btnStageShareX").addEventListener("click", reopenResult);
    document.getElementById("btnOpenResultModal").addEventListener("click", reopenResult);
    document.getElementById("btnStatsShareX").addEventListener("click", reopenResult);

    document.getElementById("btnCloseResultModal").addEventListener("click", () => this.closeResultModal());
    document.getElementById("resultModalBackdrop").addEventListener("click", () => this.closeResultModal());
    document.getElementById("btnResultExplore").addEventListener("click", () => this.closeResultModal());
    document.getElementById("btnResultShareX").addEventListener("click", () => this.shareToXWithPhoto());
    document.getElementById("btnResultDownloadPng").addEventListener("click", () => this.downloadResultPhoto());
    document.getElementById("btnResultOpenStats").addEventListener("click", () => {
      this.closeResultModal();
      const statsTab = document.querySelector('.side-tab[data-tab="stats"]');
      if (statsTab) statsTab.click();
    });
  }

  setEnvironment(env, save = true) {
    this.state.env = env;
    document.body.classList.toggle("env-day", env === "day");
    document.body.classList.toggle("env-night", env === "night");
    document.getElementById("btnEnvDay").classList.toggle("active", env === "day");
    document.getElementById("btnEnvNight").classList.toggle("active", env === "night");
    if (save) this.saveState();
  }

  setBodyTheme(theme, save = true) {
    this.state.bodyTheme = theme;
    document.body.dataset.body = theme;
    this.machineView.setBodyTheme(theme);
    document.querySelectorAll(".swatch").forEach((s) => s.classList.toggle("active", s.dataset.body === theme));
    if (save) this.saveState();
  }

  skipCurrentPair() {
    if (this.state.mode !== "build") return;
    const matchup = this.db.matchups[this.state.currentStep];
    if (!matchup) return;

    const prev = this.state.drawnPairs[matchup.id] || [matchup.drink_a_id, matchup.drink_b_id];
    if (!this.skippedByMatchup[matchup.id]) {
      this.skippedByMatchup[matchup.id] = new Set();
    }
    for (const id of prev) {
      if (id) this.skippedByMatchup[matchup.id].add(id);
    }

    this.state.drawnPairs[matchup.id] = this.drawPairForMatchup(
      matchup,
      prev,
      this.skippedByMatchup[matchup.id]
    );
    vendingAudio.playButtonPress();
    this.saveState();
    this.renderAll();

    const cardsEl = document.getElementById("choiceCards");
    if (cardsEl) {
      cardsEl.classList.remove("skip-flash");
      void cardsEl.offsetWidth;
      cardsEl.classList.add("skip-flash");
    }
  }

  pickChoice(choice) {
    if (this.state.mode !== "build") return;
    const matchup = this.db.matchups[this.state.currentStep];
    if (!matchup) return;

    const pair = this.state.drawnPairs[matchup.id] || [matchup.drink_a_id, matchup.drink_b_id];
    const drinkId = choice === "A" ? pair[0] : pair[1];
    const drink = this.db.drinks[drinkId];
    if (!drink) return;

    this.state.picks[matchup.id] = drinkId;
    const cols = getColumnsForOrder(matchup.order_in_tier);

    for (const c of cols) {
      this.state.slotsByTier[matchup.tier][c] = {
        tier: matchup.tier,
        matchupId: matchup.id,
        drinkId,
        temp: drink.default_temp,
      };
    }

    this.machineView.markRecentlyPlaced(matchup.tier, cols);
    vendingAudio.playPlaceDrink();

    this.state.currentStep += 1;
    let justCompleted = false;
    if (this.state.currentStep >= this.db.matchups.length) {
      this.state.mode = "complete";
      justCompleted = true;
      vendingAudio.playCompleteFanfare();
    }

    this.saveState();
    this.renderAll();

    if (justCompleted) {
      setTimeout(() => {
        if (this.state.mode === "complete") {
          this.openResultModal({ animateCountUp: true });
        }
      }, 220);
    }
  }

  undoStep() {
    if (this.state.currentStep <= 0) return;
    this.state.currentStep -= 1;
    const matchup = this.db.matchups[this.state.currentStep];
    delete this.state.picks[matchup.id];
    const cols = getColumnsForOrder(matchup.order_in_tier);
    for (const c of cols) {
      this.state.slotsByTier[matchup.tier][c] = null;
    }
    this.state.mode = "build";
    this.saveState();
    this.renderAll();
  }

  autoFillRemaining() {
    if (this.state.mode !== "build") return;
    for (let idx = this.state.currentStep; idx < this.db.matchups.length; idx++) {
      const m = this.db.matchups[idx];
      const pair = this.state.drawnPairs[m.id] || this.drawPairForMatchup(m);
      this.state.drawnPairs[m.id] = pair;
      const drinkId = Math.random() < 0.5 ? pair[0] : pair[1];
      const drink = this.db.drinks[drinkId];
      this.state.picks[m.id] = drinkId;
      const cols = getColumnsForOrder(m.order_in_tier);
      for (const c of cols) {
        this.state.slotsByTier[m.tier][c] = {
          tier: m.tier,
          matchupId: m.id,
          drinkId,
          temp: drink.default_temp,
        };
      }
    }
    this.state.currentStep = this.db.matchups.length;
    this.state.mode = "complete";
    vendingAudio.playCompleteFanfare();
    this.saveState();
    this.renderAll();
    setTimeout(() => {
      if (this.state.mode === "complete") {
        this.openResultModal({ animateCountUp: true });
      }
    }, 180);
  }

  resetAll() {
    this.closeResultModal();
    this.state.mode = "build";
    this.state.currentStep = 0;
    this.state.picks = {};
    this.state.drawnPairs = {};
    this.skippedByMatchup = {};
    this.state.slotsByTier = {
      top: Array(14).fill(null),
      middle: Array(14).fill(null),
      bottom: Array(14).fill(null),
    };
    this.state.balance = 0;
    this.state.icReady = false;
    this.state.dispensedDrink = null;
    this.state.vendedHistory = [];
    this.state.swapSelection = null;
    this.machineView.showDispensedInChute(null);
    localStorage.removeItem(STORAGE_KEY);
    this.ensureDrawnPairs();
    this.renderAll();
    this.showToast("新しい2択ラインナップをシャッフルしました！");
  }

  // ================= COMPLETE MODE INTERACTIONS =================
  insertMoney(amount) {
    if (this.state.mode !== "complete") {
      this.showToast("まずは24回の2択を完了して自販機を完成させよう！");
      return;
    }
    this.state.icReady = false;
    this.state.balance = Math.min(2000, this.state.balance + amount);
    if (amount >= 1000) vendingAudio.playBillInsert();
    else vendingAudio.playCoinInsert();
    this.renderAll();
  }

  toggleIcReady() {
    if (this.state.mode !== "complete") {
      this.showToast("まずは自販機を完成させてからタッチしよう！");
      return;
    }
    this.state.icReady = !this.state.icReady;
    vendingAudio.playIcTouch();
    this.showToast(
      this.state.icReady
        ? "ICカード待機中 — 購入したい商品のボタンを押してください"
        : "ICカード待機を解除しました"
    );
    this.renderAll();
  }

  returnChange() {
    if (this.state.balance <= 0 && !this.state.icReady) return;
    const refunded = this.state.balance;
    this.state.balance = 0;
    this.state.icReady = false;
    vendingAudio.playCoinInsert();
    this.showToast(refunded > 0 ? `おつり ¥${refunded} を返却しました` : "IC待機を解除しました");
    this.renderAll();
  }

  handlePushButton(tier, idx) {
    if (this.state.mode !== "complete") return;
    const slot = this.state.slotsByTier[tier][idx];
    if (!slot) return;
    const drink = this.db.drinks[slot.drinkId];
    if (!drink) return;

    if (!this.state.icReady && this.state.balance < drink.price_yen) {
      vendingAudio.playButtonPress();
      this.showToast(`あと ¥${drink.price_yen - this.state.balance} 投入するか、ICタッチで購入できます！`);
      return;
    }

    if (this.state.icReady) {
      vendingAudio.playIcTouch();
      this.state.icReady = false;
    } else {
      this.state.balance -= drink.price_yen;
    }

    vendingAudio.playVendDrop();
    this.state.dispensedDrink = { ...drink, servedTemp: slot.temp };
    this.state.vendedHistory.unshift(this.state.dispensedDrink);
    this.machineView.showDispensedInChute(this.state.dispensedDrink);
    this.renderAll();

    setTimeout(() => {
      if (this.state.dispensedDrink) {
        this.openVendModal(this.state.dispensedDrink);
      }
    }, 520);
  }

  handleSlotClick(tier, idx) {
    if (this.state.mode !== "complete") return;
    const slot = this.state.slotsByTier[tier][idx];
    if (!slot) return;

    if (this.state.activeTab === "buy") {
      this.handlePushButton(tier, idx);
      return;
    }

    if (this.state.activeTab !== "edit") return;

    if (this.state.editMode === "rival") {
      this.openCatalogModal({
        mode: "replace",
        targetMatchupId: slot.matchupId,
        targetTier: tier,
        targetIndex: idx,
      });
    } else if (this.state.editMode === "swap") {
      const sel = this.state.swapSelection;
      if (!sel) {
        this.state.swapSelection = { tier, index: idx };
      } else if (sel.tier !== tier) {
        this.showToast("同じ段（上段同士・中段同士・下段同士）で並べ替えできます");
        this.state.swapSelection = { tier, index: idx };
      } else if (sel.index === idx) {
        this.state.swapSelection = null;
      } else {
        const arr = this.state.slotsByTier[tier];
        [arr[sel.index], arr[idx]] = [arr[idx], arr[sel.index]];
        this.state.swapSelection = null;
        vendingAudio.playPlaceDrink();
        this.showToast("棚の配置を入れ替えました！");
        this.saveState();
      }
      this.renderAll();
    } else if (this.state.editMode === "temp") {
      const drink = this.db.drinks[slot.drinkId];
      if (drink.temp_mode === "COLD") {
        this.showToast(`${drink.short_name} はCOLD専用です`);
        return;
      }
      if (drink.temp_mode === "HOT") {
        this.showToast(`${drink.short_name} はHOT専用です`);
        return;
      }
      slot.temp = slot.temp === "HOT" ? "COLD" : "HOT";
      vendingAudio.playButtonPress();
      this.showToast(`${drink.short_name} を ${slot.temp === "HOT" ? "あったか〜い" : "つめた〜い"} に切替！`);
      this.saveState();
      this.renderAll();
    }
  }

  replaceMatchupDrink(matchupId, newDrinkId) {
    const m = this.db.matchups.find((x) => x.id === matchupId);
    const newDrink = this.db.drinks[newDrinkId];
    if (!m || !newDrink) return;

    this.state.picks[matchupId] = newDrinkId;
    const placedIndices = [];

    this.state.slotsByTier[m.tier].forEach((slot, i) => {
      if (slot && slot.matchupId === matchupId) {
        slot.drinkId = newDrinkId;
        slot.temp = newDrink.default_temp;
        placedIndices.push(i);
      }
    });

    this.machineView.markRecentlyPlaced(m.tier, placedIndices);
    vendingAudio.playPlaceDrink();
    this.showToast(`「${newDrink.short_name}」に差し替えました！`);
    this.saveState();
    this.renderAll();
  }

  applySeasonPreset(season) {
    for (const tier of ["top", "middle", "bottom"]) {
      for (const slot of this.state.slotsByTier[tier]) {
        if (!slot) continue;
        const d = this.db.drinks[slot.drinkId];
        if (season === "summer") {
          if (d.temp_mode !== "HOT") slot.temp = "COLD";
        } else {
          slot.temp = d.default_temp;
        }
      }
    }
    vendingAudio.playButtonPress();
    this.showToast(season === "summer" ? "真夏モードに切替（全スロットCOLD設定）" : "秋冬モードに切替（下段HOT設定を復元）");
    this.saveState();
    this.renderAll();
  }

  // ================= 200-DRINK CATALOG MODAL =================
  openCatalogModal({ mode = "browse", targetMatchupId = null, targetTier = null, targetIndex = null }) {
    this.catalogCtx = {
      open: true,
      mode,
      targetMatchupId,
      targetTier,
      targetIndex,
      filter: mode === "replace" && targetMatchupId ? "pool" : "all",
      query: "",
    };

    const total = Object.keys(this.db.drinks).length;
    const poolBtn = document.getElementById("catFilterPool");
    poolBtn.classList.toggle("hidden", mode !== "replace");

    if (mode === "replace" && targetMatchupId) {
      const m = this.db.matchups.find((x) => x.id === targetMatchupId);
      document.getElementById("catalogModalTitle").textContent = `「${m?.title || "スロット"}」の商品を差し替え`;
      document.getElementById("catalogModalSubtitle").textContent =
        "同カテゴリのおすすめ候補、または全200種から好きな実写ドリンクを選んでクリックしてください";
    } else {
      document.getElementById("catalogModalTitle").textContent = `全${total}種 リアル飲料図鑑`;
      document.getElementById("catalogModalSubtitle").textContent =
        "2024〜2026年の新商品・フレーバー違い・定番缶コーヒーまで全200商品を収録（実写ボトルDB）";
    }

    document.getElementById("catalogSearch").value = "";
    document.querySelectorAll("#catalogFilters .cat-pill").forEach((b) =>
      b.classList.toggle("active", b.dataset.filter === this.catalogCtx.filter)
    );
    document.getElementById("catalogModal").classList.remove("hidden");
    this.renderCatalogGrid();
  }

  closeCatalogModal() {
    this.catalogCtx.open = false;
    document.getElementById("catalogModal").classList.add("hidden");
  }

  renderCatalogGrid() {
    const allDrinks = Object.values(this.db.drinks);
    const { filter, query, mode, targetMatchupId } = this.catalogCtx;
    const currentId = targetMatchupId ? this.state.picks[targetMatchupId] : null;
    const targetMatchup = targetMatchupId
      ? this.db.matchups.find((x) => x.id === targetMatchupId)
      : null;
    const poolSet = new Set(targetMatchup?.pool_ids || []);

    let list = allDrinks.filter((d) => {
      if (filter === "pool" && poolSet.size > 0 && !poolSet.has(d.id)) return false;
      if (filter === "new" && !d.is_new) return false;
      if ((filter === "top" || filter === "middle" || filter === "bottom") && d.tier !== filter) return false;
      if (query) {
        const hay = `${d.name} ${d.short_name} ${d.brand} ${d.manufacturer} ${d.category} ${d.subcategory} ${d.market_rank_tag} ${d.sales_note}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    list.sort((a, b) => b.is_new - a.is_new || b.popularity_score - a.popularity_score);

    document.getElementById("catalogCountBar").textContent =
      `${list.length} / ${allDrinks.length} 商品を表示中${mode === "replace" ? "（クリックで差し替え）" : "（クリックで詳細）"}`;

    const grid = document.getElementById("catalogGrid");
    grid.innerHTML = "";
    const frag = document.createDocumentFragment();

    for (const d of list) {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "catalog-item" + (d.id === currentId ? " is-current" : "");
      const isHot = d.default_temp === "HOT";
      card.innerHTML = `
        <div class="catalog-thumb">
          <img src="${d.image_path}" alt="${d.name}" loading="lazy" />
          ${d.is_new ? '<span class="catalog-new-pill">NEW</span>' : ""}
          <span class="catalog-temp-pill ${isHot ? "hot" : "cold"}">${isHot ? "HOT" : "COLD"}</span>
        </div>
        <div class="catalog-item-name">${d.short_name}</div>
        <div class="catalog-item-meta">
          <span>${d.manufacturer}</span>
          <span>${d.volume_label}</span>
        </div>
        <div class="catalog-item-price">
          <span>¥${d.price_yen}</span>
          <span class="catalog-item-action">${
            mode === "replace" ? (d.id === currentId ? "採用中" : "採用する") : d.category
          }</span>
        </div>
      `;
      card.addEventListener("click", () => {
        if (mode === "replace" && targetMatchupId) {
          this.replaceMatchupDrink(targetMatchupId, d.id);
          this.closeCatalogModal();
        } else {
          this.openVendModal({ ...d, servedTemp: d.default_temp }, true);
        }
      });
      frag.appendChild(card);
    }
    grid.appendChild(frag);
  }

  openVendModal(drink, fromCatalog = false) {
    const isHot = drink.servedTemp === "HOT";
    const ribbon = document.getElementById("vendModalTemp");
    ribbon.className = `modal-temp-ribbon ${isHot ? "hot" : "cold"}`;
    ribbon.textContent = isHot ? "あったか〜い HOT" : "つめた〜い COLD";
    document.getElementById("vendModalImg").src = drink.image_path;
    document.getElementById("vendModalMaker").textContent = drink.manufacturer;
    document.getElementById("vendModalVol").textContent = drink.volume_label;
    document.getElementById("vendModalName").textContent = drink.name;
    document.getElementById("vendModalNote").textContent = `${drink.market_rank_tag}｜${drink.sales_note}`;
    document.getElementById("vendModalPrice").textContent = `¥${drink.price_yen}`;
    document.getElementById("btnCloseVendModal").textContent = fromCatalog ? "閉じる" : "受け取る";
    document.getElementById("vendModal").classList.remove("hidden");
  }

  closeVendModal() {
    document.getElementById("vendModal").classList.add("hidden");
    this.state.dispensedDrink = null;
    this.machineView.showDispensedInChute(null);
  }

  // ================= COMPLETION RESULT & X SHARE MODAL =================
  downloadDataUrl(dataUrl, filename) {
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  isMobileDevice() {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
  }

  isMacPlatform() {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  }

  buildXShareText(analysis) {
    const customName =
      this.state.machineName && this.state.machineName !== "広告募集中"
        ? `「${this.state.machineName}」`
        : "";
    const lines = [
      `オリジナル自販機${customName}が完成！`,
      `タイプ：${analysis.archetype.title}`,
      `実売分析の想定月間売上：¥${analysis.estimatedMonthlyRevenue.toLocaleString()} / 月（平均売価 ¥${analysis.avgPrice}・無糖比率 ${analysis.sugarFreePct}%）`,
      "",
      "#MYJIHANKISTUDIO #オリジナル自販機",
    ];
    const isPublicHttp =
      (window.location.protocol === "http:" || window.location.protocol === "https:") &&
      window.location.hostname !== "localhost" &&
      window.location.hostname !== "127.0.0.1";
    if (isPublicHttp) {
      lines.push(`${window.location.origin}${window.location.pathname}`);
    }
    return lines.join("\n");
  }

  animateRevenueNumber(targetRevenue, animate) {
    const el = document.getElementById("resultRevenueValue");
    if (!el) return;
    if (this.revenueAnimFrame) {
      cancelAnimationFrame(this.revenueAnimFrame);
      this.revenueAnimFrame = null;
    }
    if (!animate) {
      el.textContent = `¥${targetRevenue.toLocaleString()}`;
      return;
    }

    const duration = 760;
    const start = performance.now();
    const tick = (now) => {
      const progress = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = Math.round((targetRevenue * eased) / 1000) * 1000;
      el.textContent = `¥${(progress >= 1 ? targetRevenue : current).toLocaleString()}`;
      if (progress < 1) {
        this.revenueAnimFrame = requestAnimationFrame(tick);
      } else {
        this.revenueAnimFrame = null;
      }
    };
    this.revenueAnimFrame = requestAnimationFrame(tick);
  }

  openResultModal({ animateCountUp = true } = {}) {
    const analysis = analyzeMachine(this.state.slotsByTier, this.db.drinks);
    if (!analysis) return;

    this.resultModalOpen = true;
    this.resultShareAsset = null;
    const token = ++this.resultRenderToken;

    document.getElementById("resultArchetypeTitle").textContent = analysis.archetype.title;
    document.getElementById("resultArchetypeDesc").textContent = analysis.archetype.desc;
    document.getElementById("resultAvgPrice").textContent = `¥${analysis.avgPrice}`;
    document.getElementById("resultSugarFree").textContent = `${analysis.sugarFreePct}%`;
    document.getElementById("resultTempRatio").textContent = `${analysis.hotCount} / ${analysis.coldCount}`;

    const noteEl = document.getElementById("resultShareNote");
    noteEl.classList.remove("is-success");
    const shortcut = this.isMacPlatform() ? "⌘+V" : "Ctrl+V";
    const supportsMobileFileShare =
      this.isMobileDevice() && typeof navigator.share === "function" && typeof navigator.canShare === "function";
    noteEl.textContent = supportsMobileFileShare
      ? "自販機の写真を添付してXなどの共有メニューを開きます"
      : `写真を自動でコピーしてXの投稿画面を開きます（${shortcut}で写真添付）`;

    const fallbackLink = document.getElementById("resultFallbackXLink");
    fallbackLink.classList.add("hidden");
    fallbackLink.removeAttribute("href");

    const photoImg = document.getElementById("resultPhotoImg");
    const photoLoading = document.getElementById("resultPhotoLoading");
    photoImg.classList.add("hidden");
    photoLoading.classList.remove("hidden");

    document.getElementById("resultModal").classList.remove("hidden");
    this.animateRevenueNumber(analysis.estimatedMonthlyRevenue, animateCountUp);

    const posterPromise = this.machineView.exportPosterAsset(
      {
        slotsByTier: this.state.slotsByTier,
        drinksById: this.db.drinks,
        bodyTheme: this.state.bodyTheme,
        machineName: this.state.machineName,
      },
      analysis
    );
    this.resultSharePromise = posterPromise;

    posterPromise
      .then((asset) => {
        if (token !== this.resultRenderToken) return;
        this.resultShareAsset = asset;
        photoImg.src = asset.dataUrl;
        photoImg.classList.remove("hidden");
        photoLoading.classList.add("hidden");
      })
      .catch(() => {
        if (token !== this.resultRenderToken) return;
        photoLoading.textContent = "写真プレビューの生成に失敗しました";
      });
  }

  closeResultModal() {
    this.resultModalOpen = false;
    this.resultRenderToken += 1;
    if (this.revenueAnimFrame) {
      cancelAnimationFrame(this.revenueAnimFrame);
      this.revenueAnimFrame = null;
    }
    const modal = document.getElementById("resultModal");
    if (modal) modal.classList.add("hidden");
  }

  async ensureResultAsset(analysis) {
    if (this.resultShareAsset) return this.resultShareAsset;
    if (this.resultSharePromise) {
      try {
        const asset = await this.resultSharePromise;
        if (asset) {
          this.resultShareAsset = asset;
          return asset;
        }
      } catch {}
    }
    const asset = await this.machineView.exportPosterAsset(
      {
        slotsByTier: this.state.slotsByTier,
        drinksById: this.db.drinks,
        bodyTheme: this.state.bodyTheme,
        machineName: this.state.machineName,
      },
      analysis
    );
    this.resultShareAsset = asset;
    return asset;
  }

  async downloadResultPhoto() {
    const analysis = analyzeMachine(this.state.slotsByTier, this.db.drinks);
    if (!analysis) return;
    const asset = await this.ensureResultAsset(analysis);
    this.downloadDataUrl(asset.dataUrl, `my-jihanki-${Date.now()}.png`);
    this.showToast("自販機の写真（PNG）を保存しました！");
  }

  async shareToXWithPhoto() {
    const analysis = analyzeMachine(this.state.slotsByTier, this.db.drinks);
    if (!analysis) return;

    const btn = document.getElementById("btnResultShareX");
    const noteEl = document.getElementById("resultShareNote");
    const fallbackLink = document.getElementById("resultFallbackXLink");
    btn.disabled = true;

    try {
      const asset = await this.ensureResultAsset(analysis);
      const shareText = this.buildXShareText(analysis);
      const xIntentUrl = `https://x.com/intent/post?text=${encodeURIComponent(shareText)}`;
      const filename = `my-jihanki-${Date.now()}.png`;

      // 1. Mobile native Web Share API with attached vending machine PNG file
      if (
        this.isMobileDevice() &&
        asset.blob &&
        typeof navigator.share === "function" &&
        typeof navigator.canShare === "function"
      ) {
        const file = new File([asset.blob], filename, { type: "image/png" });
        if (navigator.canShare({ files: [file] })) {
          try {
            await navigator.share({
              files: [file],
              title: "MY JIHANKI STUDIO",
              text: shareText,
            });
            noteEl.classList.add("is-success");
            noteEl.textContent = "自販機の写真付きで共有メニューを開きました！";
            return;
          } catch (err) {
            if (err && err.name === "AbortError") {
              return;
            }
          }
        }
      }

      // 2. Desktop / Web fallback: copy PNG to clipboard (or download if unsupported) + open X post composer
      let copiedImage = false;
      if (
        asset.blob &&
        navigator.clipboard &&
        typeof navigator.clipboard.write === "function" &&
        typeof ClipboardItem !== "undefined"
      ) {
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ "image/png": asset.blob }),
          ]);
          copiedImage = true;
        } catch {
          copiedImage = false;
        }
      }

      if (!copiedImage) {
        this.downloadDataUrl(asset.dataUrl, filename);
      }

      const popup = window.open(xIntentUrl, "_blank", "noopener,noreferrer");
      fallbackLink.href = xIntentUrl;
      fallbackLink.classList.toggle("hidden", Boolean(popup));

      const shortcut = this.isMacPlatform() ? "⌘+V" : "Ctrl+V";
      noteEl.classList.add("is-success");
      if (copiedImage) {
        noteEl.textContent = `自販機の写真をコピーしました！Xの投稿欄で ${shortcut} を押して写真を貼り付けてください。`;
        this.showToast(`写真をコピーしました！Xの投稿画面で ${shortcut} で貼り付けできます`);
      } else {
        noteEl.textContent = "自販機の写真を保存しました！開いたXの投稿画面に画像を添付してポストしてください。";
        this.showToast("自販機の写真を保存し、Xの投稿画面を開きました！");
      }
    } finally {
      btn.disabled = false;
    }
  }

  showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  // ================= RENDER =================
  renderAll() {
    const isBuild = this.state.mode === "build";
    const matchup = isBuild ? this.db.matchups[this.state.currentStep] : null;
    const activeTier = matchup ? matchup.tier : null;
    const targetIndices = matchup ? getColumnsForOrder(matchup.order_in_tier) : [];

    this.machineView.setBodyTheme(this.state.bodyTheme);
    this.machineView.setMachineName(this.state.machineName);
    this.machineView.render({
      slotsByTier: this.state.slotsByTier,
      drinksById: this.db.drinks,
      mode: this.state.mode,
      activeTier,
      targetIndices,
      balance: this.state.balance,
      icReady: this.state.icReady,
      swapSelection: this.state.swapSelection,
      editMode: this.state.editMode,
    });

    const workspace = document.getElementById("workspace");
    if (workspace) {
      workspace.classList.toggle("mode-build", isBuild);
      workspace.classList.toggle("mode-complete", !isBuild);
    }

    document.getElementById("buildView").classList.toggle("hidden", !isBuild);
    document.getElementById("completeView").classList.toggle("hidden", isBuild);
    document.getElementById("inputMachineName").value = this.state.machineName;

    const hintEl = document.getElementById("stageHintText");
    if (isBuild && matchup) {
      if (hintEl) hintEl.textContent = "";
      this.renderBuildCard(matchup);
    } else {
      if (hintEl) {
        hintEl.textContent =
          this.state.activeTab === "buy"
            ? "現金またはICタッチで購入待機し、自販機の点灯ボタンを押すと商品を取り出せます"
            : this.state.activeTab === "edit"
            ? "自販機スロットをクリックして、全200種カタログからの入替・並べ替え・温度切替ができます"
            : "全42枠の構成を日本の実売データ基準で分析しています";
      }
      this.renderCompleteView();
    }
  }

  renderBuildCard(matchup) {
    const totalSteps = this.db.matchups.length;
    const stepNum = this.state.currentStep + 1;
    const tierEl = document.getElementById("buildTierBadge");
    if (tierEl) {
      tierEl.textContent = TIER_LABELS[matchup.tier] || "上段";
    }
    document.getElementById("stepBadge").textContent = `${String(stepNum).padStart(2, "0")} / ${totalSteps}`;

    const progFill = document.getElementById("buildProgFill");
    if (progFill) {
      progFill.style.width = `${(this.state.currentStep / totalSteps) * 100}%`;
    }

    const pair = this.state.drawnPairs[matchup.id] || [matchup.drink_a_id, matchup.drink_b_id];
    const drinkA = this.db.drinks[pair[0]];
    const drinkB = this.db.drinks[pair[1]];
    this.fillCard("A", drinkA);
    this.fillCard("B", drinkB);

    document.getElementById("btnUndo").disabled = this.state.currentStep === 0;
  }

  fillCard(suffix, drink) {
    const imgEl = document.getElementById(`img${suffix}`);
    imgEl.src = drink.image_path;
    imgEl.alt = drink.name;
    document.getElementById(`name${suffix}`).textContent = drink.name;

    const makerEl = document.getElementById(`maker${suffix}`);
    if (makerEl) makerEl.textContent = drink.manufacturer;

    const priceEl = document.getElementById(`price${suffix}`);
    if (priceEl) priceEl.textContent = `¥${drink.price_yen}`;

    const tempEl = document.getElementById(`temp${suffix}`);
    if (tempEl) {
      const isHot = drink.default_temp === "HOT";
      tempEl.textContent = isHot ? "HOT" : "COLD";
      tempEl.className = `card-temp-badge ${isHot ? "hot" : "cold"}`;
    }
  }

  renderCompleteView() {
    const analysis = analyzeMachine(this.state.slotsByTier, this.db.drinks);
    if (!analysis) return;

    document.getElementById("archetypeTitle").textContent = analysis.archetype.title;
    document.getElementById("archetypeDesc").textContent = analysis.archetype.desc;

    const walletBalEl = document.getElementById("walletBalance");
    walletBalEl.textContent = this.state.icReady
      ? "IC 待機中"
      : `¥${this.state.balance}`;
    walletBalEl.classList.toggle("is-ic", this.state.icReady);
    document.getElementById("btnIcBuyMode").classList.toggle("active", this.state.icReady);
    document.getElementById("vendedCount").textContent = String(this.state.vendedHistory.length);

    const histEl = document.getElementById("vendedHistory");
    if (this.state.vendedHistory.length === 0) {
      histEl.innerHTML = '<div class="empty-note">まだ購入していません。お金を入れてボタンを押してみてください。</div>';
    } else {
      histEl.innerHTML = "";
      for (const d of this.state.vendedHistory.slice(0, 12)) {
        const row = document.createElement("div");
        row.className = "vended-row";
        row.innerHTML = `
          <img src="${d.image_path}" alt="" />
          <span class="vr-name">${d.short_name}</span>
          <span class="vr-price">¥${d.price_yen}</span>
        `;
        histEl.appendChild(row);
      }
    }

    const listEl = document.getElementById("pickedSummaryList");
    listEl.innerHTML = "";
    for (const m of this.db.matchups) {
      const drinkId = this.state.picks[m.id] || m.drink_a_id;
      const d = this.db.drinks[drinkId];
      if (!d) continue;
      const item = document.createElement("div");
      item.className = "picked-item";
      item.innerHTML = `
        <img src="${d.image_path}" alt="" />
        <span class="pi-tier">${TIER_LABELS[m.tier]}</span>
        <span class="pi-name">${d.short_name} ${m.lanes_in_final === 2 ? "×2" : "×1"}</span>
      `;
      const swapBtn = document.createElement("button");
      swapBtn.type = "button";
      swapBtn.className = "pi-swap";
      swapBtn.textContent = "変更";
      swapBtn.addEventListener("click", () => {
        this.openCatalogModal({
          mode: "replace",
          targetMatchupId: m.id,
          targetTier: m.tier,
        });
      });
      item.appendChild(swapBtn);
      listEl.appendChild(item);
    }

    document.getElementById("statRevenue").textContent = `¥${analysis.estimatedMonthlyRevenue.toLocaleString()}`;
    document.getElementById("statAvgPrice").textContent = `¥${analysis.avgPrice}`;
    document.getElementById("statSugarFree").textContent = `${analysis.sugarFreePct}%`;
    document.getElementById("statTempRatio").textContent = `${analysis.hotCount} / ${analysis.coldCount}`;

    const catEl = document.getElementById("statCategoryBars");
    catEl.innerHTML = "";
    for (const c of analysis.categories) {
      const row = document.createElement("div");
      row.className = "sbar-row";
      row.innerHTML = `
        <span class="sbar-name">${c.name}</span>
        <div class="sbar-track"><div class="sbar-fill" style="width:${c.pct}%;background:${c.color}"></div></div>
        <span class="sbar-val">${c.count}本</span>
      `;
      catEl.appendChild(row);
    }

    const makerEl = document.getElementById("statMakerBars");
    makerEl.innerHTML = "";
    for (const mk of analysis.makers) {
      const row = document.createElement("div");
      row.className = "sbar-row";
      row.innerHTML = `
        <span class="sbar-name">${mk.name}</span>
        <div class="sbar-track"><div class="sbar-fill" style="width:${mk.pct}%;background:var(--brand)"></div></div>
        <span class="sbar-val">${mk.count}本</span>
      `;
      makerEl.appendChild(row);
    }
  }
}

const app = new VendingMakerApp();
app.init();
