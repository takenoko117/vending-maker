/**
 * Realistic Japanese Vending Machine DOM Renderer + Canvas PNG Poster Exporter.
 * Renders 14 columns x 3 rows (42 slots) with proportional real drink photos,
 * glowing COLD/HOT strips, price plates, push buttons, 7-segment balance LED,
 * and interactive pickup chute animation.
 */

export class VendingMachineView {
  constructor(callbacks) {
    this.cb = callbacks;
    this.grids = {
      top: document.getElementById("grid-top"),
      middle: document.getElementById("grid-middle"),
      bottom: document.getElementById("grid-bottom"),
    };
    this.rails = {
      top: document.getElementById("rail-top"),
      middle: document.getElementById("rail-middle"),
      bottom: document.getElementById("rail-bottom"),
    };
    this.tierEls = {
      top: document.querySelector(".vm-tier-top"),
      middle: document.querySelector(".vm-tier-middle"),
      bottom: document.querySelector(".vm-tier-bottom"),
    };
    this.machineEl = document.getElementById("vendingMachine");
    this.lowerDeckImg = document.getElementById("lowerDeckImg");
    this.ledBalance = document.getElementById("ledBalance");
    this.lampSelling = document.getElementById("lampSelling");
    this.chuteDispensed = document.getElementById("chuteDispensed");
    this.chuteFlap = document.getElementById("chuteFlap");
    this.icReader = document.getElementById("btnIcReader");
    this.nameplateText = document.getElementById("machineNameText");

    this.lastPlacedKeys = new Set();
  }

  setBodyTheme(theme) {
    this.machineEl.className = `vending-machine body-${theme}`;
    document.body.dataset.body = theme;
    if (this.lowerDeckImg) {
      const valid = ["white", "red", "blue", "silver", "dark", "wood"];
      const t = valid.includes(theme) ? theme : "white";
      const nextSrc = `images/hardware/vm_lower_${t}.jpg`;
      if (!this.lowerDeckImg.getAttribute("src")?.endsWith(nextSrc)) {
        this.lowerDeckImg.src = nextSrc;
      }
    }
  }

  setMachineName(name) {
    this.nameplateText.textContent = name || "広告募集中";
  }

  markRecentlyPlaced(tier, indices) {
    this.lastPlacedKeys.clear();
    for (const idx of indices) {
      this.lastPlacedKeys.add(`${tier}:${idx}`);
    }
  }

  render(state) {
    const {
      slotsByTier,
      drinksById,
      mode,
      activeTier,
      targetIndices,
      balance,
      icReady,
      swapSelection,
      editMode,
    } = state;

    // LED balance display
    if (icReady) {
      this.ledBalance.textContent = "ICOK";
    } else {
      this.ledBalance.textContent = String(Math.min(9999, balance)).padStart(4, "0");
    }
    this.lampSelling.classList.toggle("on", mode === "complete");
    this.icReader.classList.toggle("ic-active", icReady);

    for (const tier of ["top", "middle", "bottom"]) {
      this.tierEls[tier].classList.toggle("active-tier", mode === "build" && activeTier === tier);
      const grid = this.grids[tier];
      const rail = this.rails[tier];
      grid.innerHTML = "";
      rail.innerHTML = "";

      const slots = slotsByTier[tier];
      for (let i = 0; i < 14; i++) {
        const slot = slots[i];
        const drink = slot && slot.drinkId ? drinksById[slot.drinkId] : null;
        const isTarget = mode === "build" && activeTier === tier && targetIndices.includes(i);
        const isSwapSel =
          mode === "complete" &&
          editMode === "swap" &&
          swapSelection &&
          swapSelection.tier === tier &&
          swapSelection.index === i;

        // --- Drink Display Slot ---
        const slotEl = document.createElement("div");
        slotEl.className = "vm-slot";
        if (drink) slotEl.classList.add("filled");
        else slotEl.classList.add("empty-placeholder");
        if (isTarget) slotEl.classList.add("target-slot");
        if (isSwapSel) slotEl.classList.add("swap-selected");

        if (drink) {
          const img = document.createElement("img");
          img.src = drink.image_path;
          img.alt = drink.name;
          img.className = `vm-drink-img size-${drink.container_type}`;
          if (this.lastPlacedKeys.has(`${tier}:${i}`)) {
            img.classList.add("just-placed");
          }
          slotEl.appendChild(img);

          const tip = document.createElement("div");
          tip.className = "vm-slot-tooltip";
          tip.textContent = `${drink.short_name} ¥${drink.price_yen}`;
          slotEl.appendChild(tip);
        } else {
          const ghost = document.createElement("div");
          ghost.className = "vm-slot-ghost";
          ghost.textContent = isTarget ? "ここ" : `${i + 1}`;
          slotEl.appendChild(ghost);
        }

        slotEl.addEventListener("click", () => {
          this.cb.onSlotClick(tier, i);
        });
        grid.appendChild(slotEl);

        // --- Bottom Hardware Rail (COLD/HOT strip + Price Plate + Push Button) ---
        const railCell = document.createElement("div");
        railCell.className = "vm-rail-cell";

        const strip = document.createElement("div");
        if (drink) {
          const isHot = slot.temp === "HOT";
          strip.className = `vm-temp-strip ${isHot ? "hot" : "cold"}`;
          strip.textContent = isHot ? "あったか〜い" : "つめた〜い";
        } else {
          strip.className = "vm-temp-strip empty";
        }
        railCell.appendChild(strip);

        const priceTag = document.createElement("div");
        priceTag.className = "vm-price-tag";
        priceTag.textContent = drink ? `¥${drink.price_yen}` : "---";
        railCell.appendChild(priceTag);

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "vm-push-btn";
        const canBuy =
          mode === "complete" &&
          Boolean(drink) &&
          (icReady || balance >= drink.price_yen);

        if (canBuy) {
          btn.classList.add("buyable");
          btn.title = `${drink.name}（¥${drink.price_yen}）を購入`;
        } else if (drink && mode === "complete") {
          btn.title = `お金を入れるかICタッチして購入（¥${drink.price_yen}）`;
        } else {
          btn.disabled = true;
        }

        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this.cb.onButtonPress(tier, i);
        });
        railCell.appendChild(btn);

        rail.appendChild(railCell);
      }
    }

    // Clear one-shot placement animation markers after render
    this.lastPlacedKeys.clear();
  }

  showDispensedInChute(drink) {
    this.chuteDispensed.innerHTML = "";
    if (!drink) {
      this.chuteFlap.classList.remove("has-drink");
      return;
    }
    const img = document.createElement("img");
    img.src = drink.image_path;
    img.alt = drink.name;
    this.chuteDispensed.appendChild(img);
    this.chuteFlap.classList.add("has-drink");
  }

  /**
   * Render a crisp downloadable high-res PNG poster using the real photographic
   * hardware plates (vm_interior_back.jpg, vm_lower_<theme>.jpg, recycle_bin.png).
   */
  async exportPosterPng(state, analysis) {
    const { dataUrl } = await this.exportPosterAsset(state, analysis);
    return dataUrl;
  }

  async exportPosterAsset(state, analysis) {
    const W = 1520;
    const H = 1720;
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext("2d");

    const isNight = document.body.classList.contains("env-night");
    const theme = ["white", "red", "blue", "silver", "dark", "wood"].includes(state.bodyTheme)
      ? state.bodyTheme
      : "white";

    // 1. Street background
    try {
      const bgImg = await loadImage(isNight ? "images/bg_night_street.jpg" : "images/bg_day_street.jpg");
      const scale = Math.max(W / bgImg.width, H / bgImg.height);
      const dw = bgImg.width * scale;
      const dh = bgImg.height * scale;
      ctx.drawImage(bgImg, (W - dw) / 2, H - dh, dw, dh);
      ctx.fillStyle = isNight ? "rgba(6, 10, 20, 0.42)" : "rgba(15, 23, 42, 0.14)";
      ctx.fillRect(0, 0, W, H);
    } catch {
      ctx.fillStyle = "#111827";
      ctx.fillRect(0, 0, W, H);
    }

    // Load photographic hardware assets
    const [interiorImg, lowerImg, binImg] = await Promise.all([
      loadImage("images/hardware/vm_interior_back.jpg").catch(() => null),
      loadImage(`images/hardware/vm_lower_${theme}.jpg`).catch(() => null),
      loadImage("images/hardware/recycle_bin.png").catch(() => null),
    ]);

    const enamelColors = {
      white: ["#f2f3f4", "#dadbdd", "#d91a21"],
      red: ["#c81b25", "#9d111a", "#c81b25"],
      blue: ["#186dd0", "#0d4c98", "#006ec8"],
      silver: ["#bac4d0", "#98a3b1", "#1f3b5c"],
      dark: ["#343d4b", "#1f2530", "#181c24"],
      wood: ["#6d4528", "#4c2d17", "#6d4528"],
    };
    const [topC, botC, accentC] = enamelColors[theme] || enamelColors.white;

    const mx = 120;
    const my = 96;
    const mw = 1120;
    const lowerH = lowerImg ? Math.round(mw * (lowerImg.height / lowerImg.width)) : 625;
    const upperH = 852;
    const mh = upperH + lowerH;

    // 2. Machine outer steel cabinet
    ctx.save();
    ctx.shadowColor = isNight ? "rgba(175, 228, 255, 0.35)" : "rgba(0, 0, 0, 0.56)";
    ctx.shadowBlur = isNight ? 74 : 48;
    ctx.shadowOffsetY = 24;
    const bodyGrad = ctx.createLinearGradient(mx, my, mx, my + upperH);
    bodyGrad.addColorStop(0, topC);
    bodyGrad.addColorStop(1, botC);
    roundRect(ctx, mx, my, mw, mh, 12);
    ctx.fillStyle = bodyGrad;
    ctx.fill();
    ctx.restore();

    // 3. Upper Showcase Window with real photographed ribbed interior
    const sx = mx + 26;
    const sy = my + 24;
    const sw = mw - 52;
    const sh = upperH - 42;
    roundRect(ctx, sx - 8, sy - 8, sw + 16, sh + 16, 8);
    ctx.fillStyle = "#1c2026";
    ctx.fill();

    const tierHeights = [278, 272, 248];
    const tierNames = ["top", "middle", "bottom"];
    const sizeScale = {
      pet_tall: 0.96,
      pet_std: 0.91,
      pet_small: 0.78,
      bottle_can: 0.88,
      can_tall: 0.82,
      can_slim: 0.76,
      can_short: 0.65,
      mini_bottle: 0.68,
    };

    const imgCache = new Map();
    const uniquePaths = new Set();
    for (const t of tierNames) {
      for (const s of state.slotsByTier[t]) {
        if (s?.drinkId && state.drinksById[s.drinkId]) {
          uniquePaths.add(state.drinksById[s.drinkId].image_path);
        }
      }
    }
    await Promise.all(
      [...uniquePaths].map(async (p) => {
        try {
          imgCache.set(p, await loadImage(p));
        } catch {}
      })
    );

    let cy = sy;
    for (let ti = 0; ti < 3; ti++) {
      const tier = tierNames[ti];
      const th = tierHeights[ti];
      const shelfAreaH = th - 62;

      if (interiorImg) {
        ctx.drawImage(interiorImg, sx, cy, sw, shelfAreaH);
      } else {
        ctx.fillStyle = "#e8eef4";
        ctx.fillRect(sx, cy, sw, shelfAreaH);
      }

      const colW = sw / 14;
      const slots = state.slotsByTier[tier];
      for (let i = 0; i < 14; i++) {
        const slot = slots[i];
        const drink = slot?.drinkId ? state.drinksById[slot.drinkId] : null;
        const cx = sx + i * colW + colW / 2;
        const baseY = cy + shelfAreaH - 6;

        if (drink) {
          const im = imgCache.get(drink.image_path);
          if (im) {
            const maxH = (shelfAreaH - 16) * (sizeScale[drink.container_type] || 0.85);
            const maxW = colW - 4;
            const sc = Math.min(maxW / im.width, maxH / im.height);
            const dw = im.width * sc;
            const dh = im.height * sc;

            ctx.fillStyle = "rgba(15,23,42,0.34)";
            ctx.beginPath();
            ctx.ellipse(cx, baseY + 1, dw * 0.42, 4, 0, 0, Math.PI * 2);
            ctx.fill();

            ctx.drawImage(im, cx - dw / 2, baseY - dh, dw, dh);
          }
        }

        // Rail bar
        const ry = cy + shelfAreaH;
        ctx.fillStyle = "#1b1f26";
        ctx.fillRect(sx + i * colW, ry, colW, 62);

        const isHot = slot?.temp === "HOT";
        ctx.fillStyle = isHot ? "#dc2626" : "#0284c7";
        roundRect(ctx, sx + i * colW + 2, ry + 5, colW - 4, 14, 2);
        ctx.fill();

        if (drink) {
          ctx.fillStyle = "#f1f5f9";
          roundRect(ctx, sx + i * colW + 2, ry + 22, colW - 4, 16, 2);
          ctx.fill();
          ctx.fillStyle = "#0f172a";
          ctx.font = "900 11.5px 'Noto Sans JP', sans-serif";
          ctx.textAlign = "center";
          ctx.fillText(`¥${drink.price_yen}`, cx, ry + 34);
        }

        ctx.fillStyle = "#9ca3af";
        roundRect(ctx, sx + i * colW + 7, ry + 42, colW - 14, 13, 6);
        ctx.fill();
      }

      // Metallic shelf lip
      ctx.fillStyle = "#cfd6df";
      ctx.fillRect(sx, cy + shelfAreaH - 4, sw, 6);
      cy += th + 4;
    }

    // Tempered glass specular reflection
    const glassGrad = ctx.createLinearGradient(sx, sy, sx + sw * 0.65, sy + sh * 0.8);
    glassGrad.addColorStop(0, "rgba(255,255,255,0.18)");
    glassGrad.addColorStop(0.28, "rgba(255,255,255,0.02)");
    glassGrad.addColorStop(0.65, "rgba(255,255,255,0)");
    glassGrad.addColorStop(0.78, "rgba(255,255,255,0.07)");
    glassGrad.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = glassGrad;
    ctx.fillRect(sx, sy, sw, sh);

    // 4. Real Photorealistic Lower Hardware Plate
    const ly = my + upperH;
    if (lowerImg) {
      ctx.save();
      if (isNight) ctx.filter = "brightness(0.76) contrast(1.06)";
      ctx.drawImage(lowerImg, mx, ly, mw, lowerH);
      ctx.restore();
    }

    // Backlit Poster Text inside real aluminum frame
    const px = mx + mw * 0.117;
    const py = ly + lowerH * 0.074;
    const pw = mw * 0.346;
    const ph = lowerH * 0.40;
    ctx.fillStyle = "rgba(255, 255, 255, 0.96)";
    roundRect(ctx, px, py, pw, ph, 6);
    ctx.fill();
    ctx.fillStyle = accentC;
    roundRect(ctx, px, py, 8, ph, 3);
    ctx.fill();
    ctx.fillStyle = accentC;
    ctx.textAlign = "left";
    ctx.font = "800 13px 'Plus Jakarta Sans', sans-serif";
    ctx.fillText("OFFICIAL SELECTION · 42 LANES", px + 24, py + 34);
    ctx.fillStyle = "#14171f";
    ctx.font = "900 32px 'Noto Sans JP', sans-serif";
    ctx.fillText((state.machineName || "広告募集中").slice(0, 14), px + 24, py + ph * 0.56, pw - 40);
    if (analysis) {
      ctx.fillStyle = "#586170";
      ctx.font = "700 13.5px 'Noto Sans JP', sans-serif";
      ctx.fillText(
        `${analysis.archetype.title} ｜ 想定月商 ¥${analysis.estimatedMonthlyRevenue.toLocaleString()}`,
        px + 24,
        py + ph - 22,
        pw - 40
      );
    }

    // 7-Segment LED digits inside real glass screen
    const lx = mx + mw * 0.757;
    const lsy = ly + lowerH * 0.094;
    const lsw = mw * 0.133;
    const lsh = lowerH * 0.106;
    ctx.fillStyle = "#ff7b29";
    ctx.textAlign = "right";
    ctx.font = "800 28px 'JetBrains Mono', monospace";
    ctx.fillText("0000", lx + lsw - 10, lsy + lsh * 0.65);

    // 5. Real Photorealistic Side Recycle Bin
    if (binImg) {
      const bw = 180;
      const bh = Math.round(bw * (binImg.height / binImg.width));
      ctx.save();
      if (isNight) ctx.filter = "brightness(0.72)";
      ctx.drawImage(binImg, mx + mw + 22, my + mh - bh + 6, bw, bh);
      ctx.restore();
    }

    // Subtle footer caption
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.textAlign = "center";
    ctx.font = "700 18px 'Plus Jakarta Sans', 'Noto Sans JP', sans-serif";
    ctx.fillText("MY JIHANKI STUDIO — オリジナル自販機メーカー", W / 2, H - 38);

    const dataUrl = canvas.toDataURL("image/png");
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    return { dataUrl, blob };
  }
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const im = new Image();
    im.crossOrigin = "anonymous";
    im.onload = () => resolve(im);
    im.onerror = reject;
    im.src = src;
  });
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
