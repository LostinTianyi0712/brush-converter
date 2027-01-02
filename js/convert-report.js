/* BrushConv conversion reports, install scripts, compare HTML, and tip hints (browser + node)
 * Extracted from core/convert.js (Round 469) to keep convert.js focused on conversion pipeline.
 */
(function (root) {
  "use strict";

  function isSutTarget(target) {
    return target === 'sut' || target === 'mtd' || target === 'udongman_sut' || target === 'udongman_mtd';
  }

  function isStaticImageTarget(target) {
    return target === 'png' || target === 'texture_png' || target === 'pat';
  }

  // 静态导图本身不含画笔行为；不能让用户误以为 PNG 能当笔刷试画。
  function cspStrokeRisks(brush, target, loss, opts) {
    const risks = [];
    const main = loss ? loss.mainLost : brush.cspRibbon;
    const sub = loss ? loss.subLost : brush.cspDualRibbon && brush.dualOn;
    const image = isStaticImageTarget(target);
    if (main || sub) {
      const layer = main ? (sub ? '主笔和副笔' : '主笔') : '副笔';
      if (image) {
        risks.push(['CSP 飘带（仅导出静态图）', layer + '的 CSP 飘带属于笔画效果，静态图不包含沿路径弯曲的设置。请保留原文件。']);
      } else if (target === 'bru' && main && !sub) {
        risks.push(['CSP 飘带（已映射画世界丝带，弯处待核对）', '主笔的 CSP 飘带已写入画世界丝带开关，但跨引擎沿路径变形算法不同，转弯时仍可能断开。请保留原文件，导入后试画弧线。']);
      } else {
        risks.push(['CSP 飘带（弯处可能断线）', layer + '的 CSP 飘带未写入，图案不能沿路径连续变形，转弯时可能断开。请保留原文件，导入后试画弧线。']);
      }
    }
    // 只提示已核实的非手动档；未知旋转控制码不推断成动态。
    if (!image && !isSutTarget(target)) {
      if (brush._cspStroke?.autoIntervalType === 2) {
        risks.push(['CSP 自动间距', '未映射 CSP 的自动间距规则，导入后请核对实际点距。']);
      }
      if (brush.dualOn && brush._cspDualStroke?.autoIntervalType === 2) {
        risks.push(['CSP 副笔自动间距', 'CSP 副笔的自动间距规则未写入；若目标保留独立副笔，请核对副笔点距。']);
      }
      const spray = cspAdobeSprayRisks(brush, target, opts);
      risks.push(...spray);
      const adobeDual = !spray.length && brush.dualOn && brush.dualBrush?.enabled !== false &&
          ['csp', 'mtd', 'csp-decrypted'].includes(brush.source) &&
          ['abr', 'tpl', 'udongman', 'gopaint_abr'].includes(target);
      if (adobeDual && brush._cspDualTextureDensity > 0) {
        risks.push(['CSP 副笔纹理', 'CSP 副笔纹理未独立写入，原纹理浓度为 ' +
          brush._cspDualTextureDensity + '%。请检查双笔叠印处的纸纹与明暗。']);
      }
      const density = brush.dualBrush?.opacity ?? brush.dualSubBrush?.opacity;
      if (adobeDual && Number.isFinite(density) && density >= 0 && density < 1) {
        const value = Math.round(density * 10000) / 100 + '%';
        const baked = brush.dualTip && brush.dualBlendMode === 'multiply';
        risks.push(['CSP 副笔流量', baked
          ? 'CSP 副笔流量 ' + value + ' 已近似合入正片叠底的副笔尖，无法单独调节。请核对笔迹浓淡。'
          : 'CSP 副笔流量 ' + value + ' 未写入。直接减淡副笔尖可能导致无墨，请试画并核对双笔混合效果。']);
      }
      // 只披露源开关未映射，不推断在当前间距/校正设置下一定产生差异。
      const layers = key => {
        const primary = brush._cspStroke?.[key] === 1;
        const secondary = brush.dualOn && brush._cspDualStroke?.[key] === 1;
        return primary ? (secondary ? '主笔和副笔' : '主笔') : (secondary ? '副笔' : '');
      };
      const adjust = layers('adjustFlowByInterval'), continuous = layers('continuousPlot');
      if (adjust) risks.push(['CSP 按间距调整浓度',
        adjust + '的 CSP「按间距调整浓度」开关未映射，请核对笔尖密集处的深浅。']);
      if (continuous) risks.push(['CSP 连续喷涂',
        continuous + '的 CSP「连续喷涂」开关未映射，请核对按住笔不移动时是否继续上色。']);
    }
    return risks;
  }

  // 默认不附对比页，转换提示面板也应能看到风险。SUT / MTD 由写端按实际结果提示。
  function cspExportWarnings(brushes, target, opts) {
    if (isSutTarget(target) || target === 'texture_png') return [];
    const warnings = new Set();
    for (const brush of brushes) {
      if (!brush || brush.enabled === false) continue;
      for (const [, text] of cspStrokeRisks(brush, target, undefined, opts)) warnings.add(text);
    }
    return Array.from(warnings);
  }

  function bruFlowMapped(brush, opts) {
    const model = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./model-hsjpro.js') : root.BC?.modelHsjpro;
    return model?.projectedFlowFloor(brush, opts) !== undefined;
  }

  function goPaintStrokeRisks(brush, target, opts) {
    if (!brush || brush.source !== 'gopaint' || ['gopaint', 'gobrush', 'gopaint_set'].includes(target) || isStaticImageTarget(target)) return [];
    const risks = [];
    const hasJitter = b => Number(b?.jitterPct ?? b?.gopaintProps?.strokeJitter) > 0;
    const main = hasJitter(brush), sub = brush.dualOn && hasJitter(brush.dualSubBrush);
    if (main || sub) {
      const layer = main ? (sub ? '主笔和副笔' : '主笔') : '副笔';
      const go = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
        ? require('./gobrush.js') : root.BC?.gobrush;
      const movement = !sub && go?.scatterForExport?.(brush,opts);
      if (Number.isFinite(movement?.scatterPct) && ['bru','abr','gopaint_abr','brush','brushset','kbundle','ipv'].includes(target)) {
        risks.push(['天生会画线条抖动','按实测曲线把主笔线条抖动换算为约 ' +
          Number(movement.scatterPct.toFixed(2)) + '% 的位置散布。随机旋转单独处理，目标软件的范围和落点分布可能不同。']);
      } else if (Number.isFinite(movement?.scatterPct)) {
        risks.push(['天生会画线条抖动','主笔线条抖动已按实测曲线换算为位置散布。目标格式能否保留这种散布还需验证。']);
      } else if (movement) {
        risks.push(['天生会画线条抖动','位置散布已手动更改或超出支持范围，未按原滑块重新换算。随机旋转单独处理。']);
      } else risks.push(['天生会画线条抖动', layer + '的天生会画线条抖动未写入目标格式，未当作笔尖散布；原格式可保留。']);
    }
    if (target === 'bru') {
      if (opts?.pressure !== false && (opts?.pressure !== undefined || opts?.pressureMode !== 'off') &&
          brush._rawGobrush?.length) {
        const flow = b => {
          const v = b?.gopaintProps?.pencilPressureFlow;
          return b?.source === 'gopaint' && b.dynamicsControlFlow === 2 && b.pressureFlow !== false &&
            Number.isInteger(v) && v > 0 && v <= 100;
        };
        const m = brush.gopaintPropMeta?.pencilPressureFlow;
        const mainFlow = flow(brush) && m?.type === 'VALUE' && m.group === 'pencilPressure' &&
          m.min === -100 && m.max === 100;
        const child = brush.dualSubBrush, schema = child?.gopaintPropMeta?.pencilPressureFlow;
        const subFlow = brush.dualOn === true && brush.dualBrush?.enabled !== false && brush.dualTip &&
          schema?.type === 'VALUE' && schema.group === 'pencilPressure' && schema.min === -100 && schema.max === 100 &&
          /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(child?._gopaintSubUuid || '') && flow(child);
        if (mainFlow && !subFlow && bruFlowMapped(brush,opts)) {
          risks.push(['天生会画流量压感','天生会画主笔的独立流量压感已近似写入画世界的流量压力下限，请核对出墨。']);
        } else if (mainFlow || subFlow) {
          const layer = mainFlow ? (subFlow ? '主笔和副笔' : '主笔') : '副笔';
          risks.push(['天生会画流量压感', layer + '的独立流量压感未转换到画世界，没有合并为不透明度压感。']);
        }
      }
      // BRU f43 simulates pressure from speed; it is not GoPaint's two independent speed axes.
      const gm = brush.gopaintPropMeta || {};
      const gp = brush.gopaintProps || {};
      const axes = [['dynamicsSpeedSize', '大小'], ['dynamicsSpeedAlpha', '不透明度']]
        .filter(([key]) => {
          const m = gm[key], v = gp[key];
          return m?.type === 'VALUE' && m.group === 'dynamicsSpeed' && m.min === -100 && m.max === 100 &&
            Number.isInteger(v) && v >= -100 && v <= 100 && v !== 0;
        }).map(([, label]) => label);
      if (axes.length) {
        risks.push(['天生会画速度控制', '主笔按速度改变' + axes.join('、') + '的设置未转换到画世界；不等同于画世界的速度模拟压感。']);
      }
    } else {
      const ir = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
        ? require('./ir.js') : root.BC.ir;
      const size = ir.signedSpeed(brush, 'size'), opacity = ir.signedSpeed(brush, 'opacity');
      if (target === 'myb' || target === 'ibispaint' || target === 'ipv') {
        const capped = target === 'myb' && opacity > 0 && (brush.opacity ?? 1) >= 1;
        if (capped) risks.push(['速度不透明度', '基础不透明度已满，无法继续随速度增加。']);
        if (size || (opacity && !capped)) {
          risks.push(['天生会画速度控制', '按原方向近似映射速度变化，响应幅度需核对。', true]);
        }
      } else {
        const neg = [];
        if (size < 0) neg.push('大小');
        if (opacity < 0) neg.push('不透明度');
        if (neg.length) risks.push(['天生会画负向速度控制', '速度控制' + neg.join('、') + '的负值未映射；原 .gobrush 可保留。']);
      }
    }
    const cd = brush.gopaintColorDynamics || {};
    const negColor = ['Hue', 'Saturation', 'Brightness'].filter(k => Number(cd['colorDynamicsPressure' + k]) < 0);
    if (negColor.length) {
      risks.push(['天生会画负向压力颜色', '压力颜色动态（' + negColor.join('、') + '）为负值，未猜测到目标格式；原 .gobrush 可保留。']);
    }
    return risks;
  }

  // GIH 的各格不是独立画笔。整管导出可保留轴；跨格式或按支导出则会拆开。
  function gihRisks(brush, target, opts, kept) {
    if (target === 'texture_png') return [];
    if (target === 'gih' && opts?.gihFrames?.get?.(brush)?.fixedSpray)
      return [['CSP 双笔喷涂', '按固定粒径、方向和单次粒子数生成随机帧。散布分布为近似，副笔、独立纹理和笔压控制未保留。']];
    const pipe = brush._rawGroup;
    if (brush._rawKind !== 'gih' || !(pipe?.declaredCount > 1)) return [];
    // 整包导出的完成提示由 makeGihFiles 按实际输出分组处理，预检/报告则看选区。
    if (target === 'gih' && opts?.mode !== 'single' && (!kept || kept.has(pipe))) return [];
    const labels = { pressure:'笔压', xtilt:'横向倾斜', ytilt:'纵向倾斜', velocity:'速度',
      angular:'方向', incremental:'顺序', random:'随机', constant:'固定' };
    const axes = new Set();
    for (const token of pipe.params?.tokens || []) {
      if (/^sel\d+$/.test(token.key) && Object.prototype.hasOwnProperty.call(labels, token.value)) axes.add(labels[token.value]);
    }
    const rule = axes.size ? '（' + Array.from(axes).join('/') + '）' : '';
    const action = target === 'all' ? '跨格式输出按格转换' : '所选笔尖按格转换';
    return [['GIH 动态选帧', action + '，不保留 GIH 的选帧规则' + rule + '。如需动态效果，请全选原管道并整包导出 GIH。']];
  }

  function abrToneRisks(brush, target, opts) {
    const nonzero = v => Number.isFinite(v) && v !== 0;
    if ((target !== 'bru' && target !== 'all') || opts?.noTextureBake === true || opts?.grainBake === false ||
        brush.source !== 'abr' || !brush.hasTexture || !brush._patternPixels?.data?.length ||
        !(nonzero(brush.textureBrightness) || nonzero(brush.textureContrast))) return [];
    return [['Photoshop 纹理明暗', '转画世界时，若烘焙为笔尖，Photoshop 纹理的亮度和对比度不会带入；独立纹理层的效果需实绘核对。']];
  }

  function abrProcreateNoiseRisks(brush, target) {
    if ((target !== 'brush' && target !== 'brushset' && target !== 'all') ||
        brush.source !== 'abr' || brush.sourceFormat === 'tpl' || !brush._rawPreset ||
        brush.noise !== true || brush._rawArchive || brush._nativeArchiveBackup || brush._procreateDualBridge) return [];
    // Photoshop's Nose switch is separate from the texture baked into a sampled tip.
    return [['Photoshop 杂色', '转入 Procreate 时未单独保留 Photoshop 的「杂色」（噪点）开关，请核对笔画边缘的颗粒感。']];
  }

  function abrProcreateBrightnessRisks(brush, target, opts) {
    if ((target !== 'brush' && target !== 'brushset' && target !== 'all') ||
        brush.source !== 'abr' || !brush.hasTexture || !brush._patternPixels?.data?.length ||
        opts?.noTextureBake === true || opts?.grainBake === false) return [];
    // ABR stores a signed brightness number (e.g. -150), while the Procreate
    // archive field is bounded to [-1, 1]. This describes a field limit, not rendered brightness.
    const brightness = brush.textureBrightness;
    if (!Number.isFinite(brightness) || Math.abs(brightness) <= 100) return [];
    const percent = n => (n > 0 ? '+' : '') + n + '%';
    return [['Photoshop 纹理亮度', 'Photoshop 纹理亮度 → Procreate：' + percent(brightness) +
      ' 超过目标参数范围，按 ' + percent(Math.sign(brightness) * 100) + ' 写入；不代表笔触明暗等效。']];
  }

  function abrPressureRoundnessRisks(brush, target, opts) {
    if ((target !== 'brush' && target !== 'brushset' && target !== 'all') ||
        brush.source !== 'abr' || brush.dynamicsControlRoundness !== 2 || brush.minRoundnessRatio === 1) return [];
    if (opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off'))) return [];
    const hasFloor = Number.isFinite(brush.minRoundnessRatio);
    const note = hasFloor
      ? '圆度下限已写，但与静态圆度叠加后的轻重笔形状未验证。'
      : '未读取到原笔刷的圆度下限，不能确认轻重笔形状。';
    return [['Photoshop 笔压圆度', 'Photoshop 笔压圆度 → Procreate：' + note +
      '请在 Procreate「形状 → 压力圆度」检查，不要用倾斜圆度代替。']];
  }

  function kritaAirbrushRisks(brush, target) {
    if (!brush || brush.source !== 'krita' || !brush._kritaAirbrush) return [];
    if (target === 'kbundle' || target === 'kpp' || isStaticImageTarget(target)) return [];
    const rate = Number.isFinite(brush._kritaAirbrush.rate) ? '（rate=' + brush._kritaAirbrush.rate + '）' : '';
    return [['Krita 喷枪定时累积',
      'Krita 喷枪' + rate + '的按住停留/定时落章未写入目标格式；目标端没有等价的喷枪速率字段，请保留原 .kpp。']];
  }

  function cspAdobeSprayRisks(brush, target, opts) {
    if (!brush?._cspStroke?.fixedSpray || (target !== 'abr' && target !== 'tpl')) return [];
    const csp = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./csp.js') : root.BC?.csp;
    if (!csp?.adobeFixedSpray(brush,opts)) return [];
    const pressure = brush.pressureSize ? '笔压改为控制散布范围，原笔压曲线和散布下限未保留。' : '';
    return [['CSP 双笔喷涂',
      '颜色加深的两层低覆盖笔尖在 Photoshop 中叠印可能完全无墨。已按原粒径和喷涂范围近似为单笔，增强主笔尖遮罩。' + pressure + '副笔、其纹理和副流量未单独保留。']];
  }

  function procreateAdobeRisks(brush, target, opts) {
    if (brush?.source !== 'procreate' || (target !== 'abr' && target !== 'tpl')) return [];
    const pc = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./procreate.js') : root.BC?.procreate;
    if (pc?.adobeRecursiveFlow?.(brush, opts) !== undefined)
      return [['Procreate 递归混合',
        '关联图案时将原笔不透明度上限近似为单次落印的流量，让密集笔迹能逐渐叠深。笔压按导出选项设置。']];
    if (!brush.dualOn || brush.dualBrush?.enabled === false) return [];
    const dualNotes = [];
    if (pc?.adobeReducedGrainDepth?.(brush, opts) !== undefined)
      dualNotes.push(['Procreate 双笔缩放', '缩小并关联图案时，按纹理周期降低主颗粒深度，缓解两层遮罩叠加后细痕偏淡。']);
    if (brush.dualBlendMode === 6 || brush.dualBlendMode === 'difference') {
      dualNotes.push(['Procreate 差值双笔',
        '差值双笔在 Photoshop 27.2 中可能回退为颜色加深。手动切换到差值时，散布的副笔可能在主笔划外着色。']);
    }
    if (pc?.adobeLinkedSecondarySize?.(brush, opts) !== undefined)
      dualNotes.push(['Procreate 双笔副径联动', '副笔直径按主笔滑块位置与副笔尺寸范围联动计算（可手动指定副笔直径覆盖）。']);
    if (dualNotes.length) return dualNotes;
    return [];
  }

  // Adobe 双笔面板没有第二个独立的图案槽。区分投影到副尖和完全丢失。
  function procreateSecondaryGrainRisks(brush, target, opts) {
    if (brush?.source !== 'procreate' || !brush.dualOn || brush.dualBrush?.enabled === false ||
        !['abr', 'tpl', 'udongman', 'gopaint_abr'].includes(target)) return [];
    const sub = brush.dualSubBrush;
    const rgba = sub?._grainRgba?.rgba;
    if (!sub?.hasTexture || sub.textureDepth === 0 || !rgba?.length ||
        (!sub.textureInverted && !rgba.some(v => v !== 255))) return [];
    const pc = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./procreate.js') : root.BC?.procreate;
    if ((target === 'abr' || target === 'tpl') && pc?.adobeSecondaryGrain?.(brush, opts))
      return [['Procreate 副笔颗粒',
        '副笔颗粒仅将随笔尖移动和缩放的部分按固定位置近似烘入副笔尖，深度抖动按平均值近似。未保留独立移动、随机偏移和深度动态，请核对叠印处的纹理与明暗。']];
    return [['Procreate 副笔颗粒',
      '副笔颗粒未独立写入。双笔遮罩只使用副笔尖，请核对叠印处的纹理与明暗。']];
  }

  function procreateGrainFollowRisks(brush, target) {
    if (!brush || brush.source !== 'procreate' || !brush.grainRotationFollow) return [];
    if (target === 'brush' || target === 'brushset' || isStaticImageTarget(target)) return [];
    return [['Procreate 颗粒跟随笔划',
      'Procreate 颗粒旋转的「跟进描边」(textureRotation=-1.0) 未写入目标格式；固定旋转或烘焙不能表达随笔方向旋转，请保留原 .brush。']];
  }

  function kritaTextureOffsetRisks(brush, target, opts) {
    if ((target !== 'brush' && target !== 'brushset' && target !== 'all') ||
        brush.source !== 'krita' || !brush.hasTexture || !brush._grainRgba?.rgba?.length ||
        opts?.noTextureBake || opts?.grainBake === false) return [];
    const risks = [];
    if (brush.textureDepth === 1 && !brush.textureInverted) {
      if (brush._rawParsedFlags?.gradedSubtractAlpha || brush._rawParsedFlags?.tiledSubtractAlpha)
        risks.push(['Krita 减法纹理压感',
          'Krita 减法纹理已保留全强度的深浅图案；Procreate 未还原原来的纹理强度压感曲线和叠加行为，请试画轻重笔。']);
      if (brush._rawParsedFlags?.tiledSubtractAlpha)
        risks.push(['Krita 矩形颗粒平铺',
          'Krita 矩形纹理按原像素重复拼成方形，未拉伸；Procreate 的实际纹理疏密仍需试画。']);
    }
    const offsets = brush._kritaTextureOffset;
    if (!offsets) return risks;
    if (typeof offsets.x === 'boolean' && typeof offsets.y === 'boolean') {
      if (offsets.x !== offsets.y) risks.push(['Krita 单轴随机偏移',
        'Krita 的纹理只在一条轴上随机偏移；Procreate 只有总开关，未还原逐轴设置。']);
    } else {
      risks.push(['Krita 纹理偏移旗标不全',
        'Krita 纹理只读到一条轴的随机偏移设置，未猜测另一条轴。']);
    }
    if (offsets.fixed) risks.push(['Krita 固定纹理偏移',
      'Krita 的非零固定纹理偏移未写入 Procreate；关闭偏移抖动并不等于恢复原起始位置。']);
    return risks;
  }

  const KRITA_BRU_SUBTRACT_WARNING =
    '画世界：Krita 减法纹理只按标称笔径和全强度烘成静态笔尖；不会保留画布上的网点相位或纹理压感。';
  function kritaBruSubtractRisks(brush, target, opts) {
    if (target !== 'bru' && target !== 'all') return [];
    const krita = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./krita.js') : root.BC?.krita;
    return krita?.staticBruSubtractEligible(brush, opts)
      ? [['Krita 减法纹理静态烘焙', KRITA_BRU_SUBTRACT_WARNING]] : [];
  }

  function myPaintProcreateBrightnessRisks(brush, target) {
    if (brush.source !== 'mypaint' || brush.colorDynamicsOn === false ||
        (target !== 'brush' && target !== 'brushset' && target !== 'all')) return [];
    const procreate = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./procreate.js') : root.BC?.procreate;
    const kind = procreate?.myPaintNonRandomBrightnessKind(brush);
    if (!kind) return [];
    const label = kind === 'pressure' ? '明度压感' : '固定明度偏移';
    return [['MyPaint ' + label, 'Procreate 未保留原笔刷的' + label + '。']];
  }

  function myPaintSmudgeRisks(brush, target) {
    if (brush.source !== 'mypaint' || target === 'myb' || isStaticImageTarget(target)) return [];
    const risks = [];
    if (brush._mypaintPressureSmudge) {
      risks.push(['MyPaint 笔压混色', 'MyPaint 的笔压混色曲线未写入跨格式产物。基础混色强度不等于轻重笔的变化，请保留原 .myb。']);
    }
    if (typeof brush.smudgeLength === 'number' && isFinite(brush.smudgeLength) && Math.abs(brush.smudgeLength - 0.5) > 1e-9) {
      risks.push(['MyPaint 混色记忆长度', 'MyPaint 的 smudge_length=' + brush.smudgeLength + ' 未写入跨格式产物（目标端无已标定同义字段），请保留原 .myb。']);
    }
    if (typeof brush.smudgeRadiusLog === 'number' && isFinite(brush.smudgeRadiusLog) && Math.abs(brush.smudgeRadiusLog) > 1e-9) {
      risks.push(['MyPaint 混色取色半径', 'MyPaint 的 smudge_radius_log=' + brush.smudgeRadiusLog + ' 未写入跨格式产物（目标端无已标定同义字段），请保留原 .myb。']);
    }
    return risks;
  }

  function bruCspSprayRisks(brush, target) {
    if (brush.source !== 'bru' || !isSutTarget(target) ||
        brush.scatterOn !== true || !(brush.scatterPct > 0)) return [];
    const name = '「' + (brush.name || '未命名笔刷') + '」';
    if (!(brush.scatterCount > 1)) {
      return [['CSP 主笔喷涂未保留', name + '的主笔已开启散布，但单粒散布未写为 CSP 喷涂。']];
    }
    return [['CSP 主笔喷涂近似', name + '的主笔散布范围未等效保留：导出用它估算 CSP 粒径，可能改变单粒笔尖大小。']];
  }

  function bruPcNegativeColorRisks(brush, target, opts) {
    if (brush.source !== 'bru' || (target !== 'brush' && target !== 'brushset') ||
        opts?.pressure === false || opts?.pressureMode === 'off' || brush._nativeArchiveBackup ||
        brush._nativeArchiveRestore || brush._procreateDualBridge) return [];
    const labels = { Hue: '色相', Saturation: '饱和度', Brightness: '亮度' };
    const layers = [[brush, '主笔']];
    if (brush.dualOn && brush.dualSubBrush) layers.push([brush.dualSubBrush, '副笔']);
    return layers.flatMap(([layer, role]) => {
      const axes = (layer._bruNegativeColorPressure || []).filter(k => labels[k] &&
        !(layer['colorPressure' + k] > 0)).map(k => labels[k]);
      return axes.length ? [['画世界负向颜色压感', '「' + (brush.name || '未命名笔刷') + '」' +
        role + '的负向颜色压感（' + axes.join('、') + '）未写入 Procreate 原生压感，请保留原 BRU。']] : [];
    });
  }

  // Writers already include the warning with the actual files. Keep
  // the saved text and HTML reports explicit without a second popup.
  function ipvReportRisks(brush, target) {
    const spray = brush.source === 'csp' && target === 'ibispaint';
    if (!spray && (brush.source !== 'ibispaint' || (target !== 'sai2' && target !== 'myb'))) return [];
    const ipv = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./ibispaint.js') : root.BC?.ibispaint;
    const note = spray ? ipv?.sprayLossWarning(brush) : ipv?.substituteTipWarning(brush, target);
    return note ? [[spray ? 'CSP 喷涂' : 'IPV 笔尖图案', note]] : [];
  }

  function bruDynamicsRisks(brush, target, opts) {
    const risks = [];
    if (target === 'bru' && brush.source === 'abr' &&
        ((brush.dynamicsControlSize === 3 && brush.minSizeRatio < 1) ||
         (brush.dynamicsControlOpacity === 3 && brush.minOpacityRatio < 1))) {
      risks.push(['手写笔倾斜', '按 Photoshop 的最小直径或最小不透明度近似换算倾斜强度。倾斜比例和触发角需在画世界检查。']);
    }
    if (brush.source !== 'bru' || target === 'bru') return risks;
    const pc = target === 'brush' || target === 'brushset';
    if (brush.bruTiltOn && target === 'myb') {
      if (brush.tiltSizeDyn > 0 || brush.tiltOpacityDyn > 0) {
        risks.push(['倾斜触发角', brush.tiltAngleDeg === 0 ? '触发角为 0°，无有效倾斜区间。'
          : '按仰角折线近似，直立无偏移，低于触发角才生效。', true]);
      }
      if (brush.tiltGradationDyn > 0 || brush.tiltSpreadDyn > 0)
        risks.push(['倾斜渐变与扩散', 'MyPaint 未单独映射这两项。']);
    } else if (brush.bruTiltOn && target !== 'gobrush') {
      const text = pc ? 'Procreate 的角度动态与倾斜触发角含义不同，触发角未映射。'
        : target === 'abr' ? 'Photoshop 仅能在控制源可用时近似映射倾斜大小和不透明度，触发角、渐变和扩散未映射。'
        : '画世界的倾斜触发角未映射。';
      risks.push(['倾斜触发角', text]);
    }
    if (brush.hasTexture && brush.textureDepth !== 1 && brush.bruTexDragOffsetPct > 0 &&
        opts?.noTextureBake !== true && !pc) {
      risks.push(['纹理拖动偏移', '画世界的拖动偏移未单独映射，纹理移动方式可能变化。']);
    }
    if (brush.bruRibbon && !isSutTarget(target)) risks.push(['丝带', '画世界的丝带开关未映射。']);
    if (brush.pressureCurve?.length >= 2 && !pc && target !== 'gobrush' &&
        opts?.pressure !== false && opts?.pressureMode !== 'off') {
      const sensors = target === 'kbundle' || target === 'kpp' || target === 'myb' || isSutTarget(target);
      const active = brush.pressureOpacity || (brush.pressureSize ?? brush.pressure);
      risks.push(['全局压力曲线', target === 'myb' && !active ? '尺寸和不透明度均未启用压感，不写入压力曲线。' : sensors
        ? '仅对已开启压感的尺寸和不透明度分别近似映射，其他通道无法共用全局曲线。'
        : '未保留独立的全局压力曲线。', target === 'myb' && active]);
    }
    return risks;
  }

  function sourceRisks(brush, target, opts, kept) {
    const flow = target === 'bru' && (brush.source === 'csp' || brush.source === 'mtd') &&
      bruFlowMapped(brush,opts)
      ? [['CSP 流量压感','CSP 主笔的独立流量压感已近似写入画世界的流量压力下限，无法保留完整曲线。']] : [];
    return [...flow, ...bruDynamicsRisks(brush, target, opts), ...goPaintStrokeRisks(brush, target, opts), ...bruCspSprayRisks(brush, target), ...bruPcNegativeColorRisks(brush, target, opts), ...gihRisks(brush, target, opts, kept), ...abrToneRisks(brush, target, opts),
      ...abrProcreateBrightnessRisks(brush, target, opts), ...abrPressureRoundnessRisks(brush, target, opts), ...kritaTextureOffsetRisks(brush, target, opts),
      ...abrProcreateNoiseRisks(brush, target), ...kritaAirbrushRisks(brush, target),
      ...kritaBruSubtractRisks(brush, target, opts), ...procreateGrainFollowRisks(brush, target),
      ...procreateAdobeRisks(brush, target, opts), ...procreateSecondaryGrainRisks(brush, target, opts), ...myPaintSmudgeRisks(brush, target),
      ...myPaintProcreateBrightnessRisks(brush, target)];
  }

  function sourceExportWarnings(brushes, target, opts) {
    const warnings = new Set(cspExportWarnings(brushes, target, opts));
    for (const brush of brushes) {
      if (!brush || brush.enabled === false) continue;
      for (const [, text] of sourceRisks(brush, target, opts)) warnings.add(text);
    }
    return Array.from(warnings);
  }

  function create(deps) {
    const goWriter = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
      ? require('./gobrushWrite.js') : root.BC?.gobrushWrite;
    const {
      ir, util, png, hsjModel, zip, abr, tpl, procreate, bru, mypaint, krita, medibang, gobrush, sai2,
      pressureSizeOn, abrTaperFade, bruTaperLength, rawBrushUnchanged, nativeGimpTipFits, rawSutGroup, sutPatchGroup, sutRibbonLoss, withExportSettings, resolveDualInfo, flowCurveInfluence,
      builtinTipKey, synthTip, BRU_AUTO_SPACING_PCT, BRU_MIN_SPACING_PCT,
      bruIndependentTexture, textureGray, usesBruDabTexture, rollingPaperScale, dualBlendCode, abrDualBlendName, dualNeedsPair, autoAbrEmbedded, bruCompactSource, bruCompactFallback, bruCompactFallbackStatus,
      goPaintEditableForeignTip, editableAbrComputedMain, goPaintNativeDualStructureCandidate
    } = deps;

    /* ---------- 一键安装脚本（放进输出 ZIP，用户双击即可装进目标软件） ---------- */
    function makeInstallScripts(target) {
      const NL = String.fromCharCode(13, 10);
      const files = [];
      const mk = (name, text) => files.push({ name: name, data: util.utf8Encode(text) });
      if (target === 'abr') {
        mk('安装到Photoshop.ps1', [
          '$ErrorActionPreference = "SilentlyContinue"',
          '# 自动把 .abr 放进 Brushes、把 .pat 放进 Patterns（PS 启动时自动加载，无需手动导入）',
          '$roots = @()',
          '$roots += Join-Path $env:APPDATA "Adobe"',
          '$roots += Join-Path $env:ProgramFiles "Adobe"',
          'if (${env:ProgramFiles(x86)}) { $roots += Join-Path ${env:ProgramFiles(x86)} "Adobe" }',
          '$roots = $roots | Select-Object -Unique',
          'foreach ($root in $roots) {',
          '  if (-not (Test-Path $root)) { continue }',
          '  $psDirs = Get-ChildItem $root -Directory -Recurse -Depth 2 -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "Adobe Photoshop*" }',
          '  foreach ($ps in $psDirs) {',
          '    $br = Join-Path $ps.FullName "Presets\Brushes"',
          '    $pt = Join-Path $ps.FullName "Presets\Patterns"',
          '    if (Test-Path $br) { Get-ChildItem $PSScriptRoot -Filter *.abr -File | Copy-Item -Destination $br -Force; Write-Host ("画笔 -> " + $br) }',
          '    if (Test-Path $pt) { Get-ChildItem $PSScriptRoot -Filter *.pat -File | Copy-Item -Destination $pt -Force; Write-Host ("图案 -> " + $pt) }',
          '  }',
          '}',
          'Write-Host "完成。请重启 Photoshop，画笔在「画笔」面板，纹理图案在「图案」面板。"',
          'Write-Host "（若提示找不到目录，请手动把 .abr 拖进 Brushes、.pat 拖进 Patterns）"'
        ].join(NL));
        mk('安装到Photoshop.bat', ['@echo off', 'chcp 65001 >nul', 'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0安装到Photoshop.ps1"', 'pause', ''].join(NL));
        mk('安装说明.txt', [
          'Photoshop 安装说明（一键）',
          '1）运行「安装到Photoshop.bat」：自动把 .abr 放入 Brushes、.pat 放入 Patterns',
          '2）重启 Photoshop：画笔面板能看到笔刷，图案面板能看到纹理图案',
          '3）画笔设置 → 纹理里选中该图案，深度/缩放可调',
          '',
          '手动方式：',
          '· 画笔：画笔面板 ☰ → 载入画笔 → 选 .abr',
          '· 图案：图案面板 ☰ → 导入图案 → 先导入 .pat（必须在画笔之前）',
          '提示：.pat 是纹理图案，.abr 里的纹理引用需要它先存在。'
        ].join(NL));
      } else if (target === 'gbr' || target === 'gih') {
        mk('安装到GIMP.ps1', [
          '$ErrorActionPreference = "Stop"',
          '$dst = Join-Path $env:APPDATA "GIMP"',
          '$dir = Get-ChildItem $dst -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1',
          'if (-not $dir) { Write-Host "未找到 GIMP 用户目录（先运行一次 GIMP）"; exit 1 }',
          '$brushes = Join-Path $dir.FullName "brushes"',
          'if (-not (Test-Path $brushes)) { New-Item -ItemType Directory -Path $brushes | Out-Null }',
          'Get-ChildItem -Path (Join-Path $PSScriptRoot \'*\') -Include *.gbr,*.gih -File | Copy-Item -Destination $brushes -Force',
          'Write-Host ("已复制到 " + $brushes)',
          '$tools = Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.gtp" -File',
          'if ($tools) {',
          '  $presets = Join-Path $dir.FullName "tool-presets"',
          '  New-Item -ItemType Directory -Path $presets -Force | Out-Null',
          '  $tools | Copy-Item -Destination $presets -Force',
          '  Write-Host ("已复制工具预设到 " + $presets)',
          '}',
          'Write-Host "重启 GIMP 后生效"'
        ].join(NL));
        mk('安装到GIMP.bat', ['@echo off', 'chcp 65001 >nul', 'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0安装到GIMP.ps1"', 'pause', ''].join(NL));
        mk('安装说明.txt', 'GIMP 笔刷安装说明' + NL + '运行「安装到GIMP.bat」，然后重启 GIMP；画笔面板里即可看到。如有 .gtp，请再选择同名工具预设以应用不透明度、笔径和间距。带流量的新预设使用喷枪，关闭定时喷涂，停笔不会持续出墨。' + NL + '（.gbr 是单支位图笔刷，.gih 是一支可含多帧的管道笔刷）');
      } else if (target === 'myb') {
        mk('安装到MyPaint.ps1', [
          '$ErrorActionPreference = "SilentlyContinue"',
          '$dst = Join-Path $env:APPDATA "mypaint/brushes"',
          'if (-not (Test-Path $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }',
          'Get-ChildItem $PSScriptRoot -Filter *.myb -File | Copy-Item -Destination $dst -Force',
          'Write-Host ("已复制到 " + $dst)',
          'Write-Host "重启 MyPaint 后：笔刷 -> 笔刷组 -> 失物招领(Lost & Found) 里查看"',
          'Write-Host "想固定显示在独立分组，请再运行「登记到MyPaint分组.bat」"'
        ].join(NL));
        mk('安装到MyPaint.bat', ['@echo off', 'chcp 65001 >nul', 'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0安装到MyPaint.ps1"', 'pause', ''].join(NL));
        /* 第167轮真机：MyPaint 2 用 brushes/order.conf 显式登记分组，未登记的 .myb
           会被 brushmanager 放进 lost&found（失物招领），不会出现在默认网格。
           旧说明写「重启后笔刷列表里即可看到」属误导，这里给出准确的分组入口，
           并附一个可选的一键登记脚本（先备份 order.conf，再用无 BOM UTF-8 追加）。 */
        mk('登记到MyPaint分组.ps1', [
          '$ErrorActionPreference = "Stop"',
          '$dst = Join-Path $env:APPDATA "mypaint/brushes"',
          'if (-not (Test-Path $dst)) { Write-Host "brushes directory not found"; exit 1 }',
          '$conf = Join-Path $dst "order.conf"',
          'if (Test-Path $conf) { Copy-Item $conf ($conf + ".bak") -Force }',
          '$names = @(Get-ChildItem $PSScriptRoot -Filter *.myb -File | ForEach-Object { $_.BaseName })',
          '$block = @("Group: brushconv") + $names',
          'if (Test-Path $conf) { $block = @(Get-Content $conf -Encoding UTF8) + $block }',
          '$utf8 = New-Object System.Text.UTF8Encoding $false',
          '[System.IO.File]::WriteAllLines($conf, [string[]]$block, $utf8)',
          'Write-Host "order.conf updated; restart MyPaint -> Brush -> Brush Groups -> brushconv"'
        ].join(NL));
        mk('登记到MyPaint分组.bat', ['@echo off', 'chcp 65001 >nul', 'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0登记到MyPaint分组.ps1"', 'pause', ''].join(NL));
        mk('安装说明.txt', [
          'MyPaint 安装说明（MyPaint 2.x 实测）',
          '1）运行「安装到MyPaint.bat」：把 .myb 复制到 %APPDATA%/mypaint/brushes',
          '2）重启 MyPaint。注意：MyPaint 2 只把 order.conf 登记过的笔刷放进分组，',
          '   直接复制的文件会进「笔刷 -> 笔刷组 -> 失物招领(Lost & Found)」，',
          '   不会自动出现在默认笔刷网格里。这是 MyPaint 的机制，不是笔刷损坏。',
          '3）想固定显示在独立分组：运行「登记到MyPaint分组.bat」（会先备份 order.conf），',
          '   重启后在「笔刷 -> 笔刷组 -> brushconv」里查看。',
          '',
          '手动登记格式（brushes/order.conf，UTF-8 无 BOM）：',
          '  Group: brushconv',
          '  <笔刷文件名，不含 .myb>',
          '说明：.myb 里的 parent_brush_name 带 brushconv/ 前缀是本工具用来保存显示名的，',
          '不是 MyPaint 的父笔刷引用，不影响加载。'
        ].join(NL));
      } else if (target === 'kbundle') {
        mk('安装到Krita.ps1', [
          '$ErrorActionPreference = "SilentlyContinue"',
          '$dst = Join-Path $env:APPDATA "krita"',
          'if (-not (Test-Path $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }',
          'Get-ChildItem $PSScriptRoot -Filter *.bundle -File | Copy-Item -Destination $dst -Force',
          'Write-Host ("已复制到 " + $dst)',
          'Write-Host "注意：Krita 5 不会因复制文件自动注册预设，必须走 GUI 导入"',
          'Write-Host "Krita -> 设置 -> 管理资源库 -> + 导入 -> 选 .bundle -> 打开"'
        ].join(NL));
        mk('安装到Krita.bat', ['@echo off', 'chcp 65001 >nul', 'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0安装到Krita.ps1"', 'pause', ''].join(NL));
        mk('安装说明.txt', [
          'Krita 笔刷包安装说明（Krita 5.x 实测）',
          '重要：Krita 5 改用 SQLite 资源库，直接把 .bundle 复制到用户目录只会在',
          '「设置 -> 管理资源库」列表里显示，不会注册到画笔预设，必须走 GUI 导入：',
          '1）Krita -> 设置 -> 管理资源库 -> 「+ 导入」',
          '2）在文件对话框里选中本目录的 .bundle -> 打开',
          '3）导入后在列表里选中该包确认状态；新建画布，在「画笔预设」里按名称搜索',
          '',
          '「安装到Krita.bat」只是把 .bundle 放到 %APPDATA%/krita/ 方便第 1 步选取，',
          '不能代替 GUI 导入。把 .kpp 展开到 paintoppresets/ 同样不会自动注册。'
        ].join(NL));
      } else if (target === 'medibang') {
        mk('安装说明.txt', [
          'MediBang 笔刷安装说明',
          '每个 zip 解压后运行里面的「安装.bat」，会写入 MediBang 笔刷目录',
          '全部装完后重启 MediBang Paint Pro，笔刷列表末尾即可看到。'
        ].join(NL));
      } else if (target === 'brushset' || target === 'brush') {
        mk('安装到Procreate.txt', [
          'Procreate 笔刷安装说明',
          '1. 把 .brush/.brushset 传到 iPad（AirDrop / iCloud / 文件 App）',
          '2. 在「文件」里点该文件 → 用 Procreate 打开；或直接拖进 Procreate 画笔库',
          '.brushset 是整包，会新增一个画笔组。'
        ].join(NL));
      } else if (target === 'gobrush' || target === 'gopaint_set') {
        mk('安装到天生会画.txt', '天生会画：打开 App → 画笔 → 导入笔刷 → 选择 .gobrush（组文件选 .gobrushes）。');
      } else if (target === 'painter') {
        mk('安装到CorelPainter.txt', 'Corel Painter：笔刷选择器 → 导入 → 笔刷类别（.brushcategory）。');
      }
      return files;
    }
  
    /* ---------- 转换差异报告：每支笔刷在目标格式里保留了哪些、丢了哪些 ---------- */
    function reportTarget(target) {
      return {tpl:'abr',udongman:'abr',udongman_sut:'sut',udongman_mtd:'mtd',gopaint:'gobrush',gopaint_set:'gobrush',gopaint_abr:'abr'}[target] || target;
    }
  
    // Both report views receive original brushes. Translate BRU f123 only
    // for display, leaving raw passthrough and writer decisions unchanged.
    function reportValue(b, field) {
      if (field[3]) return field[3].source;
      if (field[1] === 'textureDepth' && b.source === 'bru' && b.hasTexture &&
          !b._bruDepthAsUi && !b._bruPaperDepthUi) return ir.f123ToDepth(b.textureDepth);
      return b[field[1]];
    }

    function bruGrainDifference(b, target) {
      if (b.source !== 'bru' || b.textureBlendMode != null) return;
      const code = b.bruTextureBlendMode;
      const name = ['正片叠底','变暗','颜色加深','线性加深','变亮','颜色减淡','叠加','实色混合',
        '差值','减去','划分','线性高度','高度','线性高度','高度'][code];
      if (!name) return;
      if ((target === 'abr' && code === 10) ||
          (target === 'kbundle' && ir.textureModeToKrita(b) === undefined))
        return '近似（' + name + '改为正片叠底，' + (target === 'abr' ? '需配套图案' : '纹理深浅需核对') + '）';
      if ((target === 'sut' || target === 'mtd') && ir.textureModeToCsp(b) === undefined)
        return '近似（纹理已写入独立素材，未保留' + name + '混合）';
      if (code === 11 || code === 12)
        return '近似（旧版' + name + '改为目标软件的' + name + '，明暗和叠印可能不同' +
          (target === 'abr' ? '，需配套图案' : '') + '）';
    }

    function reportFieldPresent(value, key, target) {
      // GBR/GIH 即使没有源间距也会写出默认值；对比页和文本报告都要说明。
      if (key === 'spacingPct' && (target === 'gbr' || target === 'gih')) return true;
      // Krita has no scatter-count field; the default 1 is not a lost user setting.
      if (key === 'scatterCount' && target === 'kbundle' && !(Number(value) > 1)) return false;
      return value !== undefined && value !== null && value !== '' && value !== false;
    }

    // 全选原管道时，区分整管透传和保留原选帧轴的改参重建；缺格时两者都不能承诺。
    function keptGihPipes(list, target, opts, rawCache) {
      if (target !== 'gih' || opts?.mode === 'single') return null;
      const groups = new Map(), kept = new Set();
      for (const b of list) {
        const pipe = b._rawGroup;
        if (b.enabled === false || b._rawKind !== 'gih' || !(pipe?.declaredCount > 1)) continue;
        if (!groups.has(pipe)) groups.set(pipe, []);
        groups.get(pipe).push(b);
      }
      for (const [pipe, cells] of groups) {
        if (cells.length !== pipe.declaredCount || pipe.count !== pipe.declaredCount ||
            !cells.sort((a, b) => a._rawGroupIndex - b._rawGroupIndex).every((b, i) => b._rawGroupIndex === i)) continue;
        kept.add(pipe);
        const raw = (opts?.name === undefined || String(opts.name).trim() === pipe.name) &&
          !/^(on|off)$/.test(opts?.pressureMode) &&
          cells.every(b => nativeGimpTipFits(b, opts?.maxTipSize ?? opts?.tipSize) && rawBrushUnchanged(b, opts));
        for (const b of cells) rawCache.set(b, raw);
      }
      return kept;
    }

    function sutSelection(brush, list, opts) {
      return opts && opts.mode === 'single' ? [brush] : list;
    }

    function cspReportRisks(brush, target, selection, opts, rawCache) {
      if (!isSutTarget(target)) {
        const risks = cspStrokeRisks(brush, target, undefined, opts);
        if (target === 'brush' || target === 'brushset')
          for (const text of cspPcFlowWarnings([brush], opts)) risks.push(['CSP 流量', text]);
        return risks;
      }
      if (rawCache.get(brush) || !(brush.cspRibbon || (brush.cspDualRibbon && brush.dualOn))) return [];
      const loss = sutRibbonLoss(brush, sutSelection(brush, selection, opts), opts);
      return cspStrokeRisks(brush, target, loss);
    }

    function nativeAbrPcFlow(brush, target) {
      return (target === 'brush' || target === 'brushset') && brush.source === 'abr' && !!brush._rawPreset &&
        !brush._rawArchive && !brush._nativeArchiveBackup && !brush._nativeArchiveRestore &&
        brush.dynamicsGlazedFlow === undefined && Number.isFinite(brush.flowPct) && brush.flowPct >= 0 && brush.flowPct <= 1;
    }
    function abrFlowDisplay(value) {
      return Number((value * 100).toPrecision(6)) + '%';
    }

    // 面向用户的易读精度：常规值最多保留两位小数，极小非零值保留两位有效数字，避免 6 位浮点噪音。
    function reportNumber(value, scale, unit) {
      const v = Number(value) * scale;
      return (v !== 0 && Math.abs(v) < 0.01 ? Number(v.toPrecision(2)) : Number(v.toFixed(2))) + unit;
    }

    function formatSpacingPercent(value) {
      if (value === undefined || value === null || value === '') return '未提供';
      if (!Number.isFinite(Number(value))) return '无效';
      const spacing = Number(value);
      const rounded = spacing > 0 && spacing < 0.1 ? Number(spacing.toPrecision(2)) : Number(spacing.toFixed(2));
      return rounded + '%';
    }
  
    function bruReportOptions(opts) {
      return Object.assign({}, opts,
        opts.grainBake === false ? { noTextureBake: true } : {},
        opts.maxTipSize === undefined && opts.tipSize !== undefined ? { maxTipSize: opts.tipSize } : {});
    }

    function bruDualRoute(b, target, opts) {
      if (target !== 'bru' || !opts || !b.dualOn || b._nativeDualFromBru) return '';
      if (b.source === 'bru') return ''; // BRU 原生双笔由写端保留（f121 链接/内嵌），不走拆对/烘焙路由
      const pixels = b.dualTip && (b.dualTip.rgba || b.dualTip.data);
      if (!pixels) return '';
      // 只有应用层 dualPair===true 才会把双笔拆成主笔+辅助条目（app.js buildBruDualPairBrushes）；
      // 无显式策略的保真模式可在单个条目中保留采样副笔。
      if (autoAbrEmbedded(b, opts) ||
          (opts.embedSubTip && opts.forceEmbedSubTip && b.bruDualEnabled !== false)) return 'compact';
      if (opts.dualPair !== true) return opts.dualBake === false || opts.noDualBake === true ? 'main' : 'bake';
      if (bruCompactSource(b, opts)) return 'compact'; // 降级由调用方先计算
      if (opts.bruEmbed === false || dualNeedsPair(b, bruReportOptions(opts))) return 'pair';
      return opts.dualBake === false || opts.noDualBake === true ? 'main' : 'bake';
    }

    function bruReportFallback(b, target, opts, outcomes) {
      if (target !== 'bru') return null;
      const actual = outcomes && outcomes.get(b);
      if (actual) return actual;
      if (bruCompactSource(b, opts)) return bruCompactFallback(b, bruReportOptions(opts), false, true);
      // Before export there is no written metadata. Reuse the writer's alpha
      // guard only for ABR masks that will actually go through the static bake.
      if (b.source === 'abr' && b._rawPreset && bruDualRoute(b, target, opts || {}) === 'bake') {
        const predicted = bruCompactFallback(b, bruReportOptions(opts || {}), true, true);
        if (predicted?.guardApplied) return predicted;
      }
      return null;
    }

    function goPaintRawCandidate(brush, opts) {
      return brush.source === 'gopaint' && !!brush._rawGobrush?.length &&
        !opts.forceRebuild && opts.fidelity !== false && opts.noTextureBake !== true && opts.grainBake !== false;
    }

    function goPaintRawUnchanged(brush, opts) {
      if (!goPaintRawCandidate(brush, opts) || opts.grainScale !== undefined) return false;
      const settings = opts.pressure === undefined && /^(on|off)$/.test(opts.pressureMode)
        ? { ...opts, pressure: opts.pressureMode === 'on' } : opts;
      return rawBrushUnchanged(brush, settings);
    }

    // Preflight has no written pixels. Reuse the original-file fingerprint
    // for the field table; the writer alone determines what actually happened.
    function goPaintDualPreview(brush, target, opts, rawCache) {
      if (!brush.dualOn || brush.enabled === false) return null;
      opts = opts || {};
      const raw = goPaintRawUnchanged(brush, opts);
      if (rawCache) rawCache.set(brush, raw);
      // Even an untouched brush may need a new identity in a grouped
      // export if another member carries the same UUID.
      if (raw && target !== 'gopaint_set') return { route:'passthrough' };
      if (goPaintRawCandidate(brush, opts)) return { route:'pendingNative' };
      if (goPaintNativeDualStructureCandidate(brush, opts)) return {route:'pendingNativeStructure'};
      if (opts.dualBake === false || opts.noDualBake === true) return { route:'main', reason:'disabled' };
      if (!(brush.dualTip?.rgba?.length || brush.dualTip?.data?.length)) {
        return { route:'main', reason:'missing-tip' };
      }
      return { route:'pending' };
    }

    function goPaintActual(brush, target, outcomes) {
      if (!brush.dualOn || brush.enabled === false) return null;
      const item = outcomes?.get(brush)?.[target === 'gobrush' ? 'gopaint' : target];
      if (!item) return null;
      const info = typeof item === 'string' ? { route:item } : item;
      return ['native', 'bake', 'noEffect', 'main', 'unknown'].includes(info.route) ? info : null;
    }

    function goPaintDualStatus(info) {
      if (!info) return '未启用';
      switch (info.route) {
        case 'passthrough': return '原样保留（不重建原生笔刷，副笔状态以原档为准）';
        case 'native': return info.reason === 'retained-structure'
          ? '原生副笔保留（不合成主副笔，两层仍在同一支笔内，UUID 不变；笔触待验证）'
          : '原生副笔保留（仍在同一支笔内，笔触待验证）';
        case 'bake': {
          const ratio = Math.round(info.alphaRatio * 10000) / 100;
          return '近似（已静态合成进单一笔尖，不保留独立副笔动态' +
            (Number.isFinite(info.alphaRatio) && ratio >= 0 ? '；笔尖墨覆盖是仅主笔的 ' + ratio + '%' : '') + '）';
        }
        case 'noEffect': return '未完整写入（合成后笔尖像素与仅主笔相同，未保留独立副笔）';
        case 'main':
          if (info.reason === 'disabled') return '丢失（已关闭合成，仅保留主笔尖）';
          if (info.reason === 'missing-tip') return '未完整写入（缺可合成的副笔图像，仅保留主笔尖）';
          if (info.reason === 'empty') return '丢失（合成后笔尖无墨，已保留主笔尖）';
          if (info.reason === 'identity-rebuild') return '丢失（组内笔刷身份重建时仅保留主笔尖）';
          return '丢失（仅保留主笔尖，未保留独立副笔）';
        case 'unknown': return '待核对（未能验证原生副笔结构）';
        case 'pendingNative': return '待导出确认（优先保原生档，重建时不保证保留独立副笔）';
        case 'pendingNativeStructure': return '待导出确认（尝试保留原生双层及现有 UUID，不合成笔尖）';
        default: return '待导出确认（尝试静态合成；不会导出多一支副笔，也不保留独立副笔动态）';
      }
    }

    // Validate the original spray materials once per row, not once per field.
    function gimpGroupReport(brush, target, opts) {
      if (target !== 'gbr' || !opts?.gimpPreset || !brush._cspStroke?.fixedSpray) return;
      const gimp = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
        ? require('./gimp.js') : root.BC?.gimp;
      return gimp?.fixedSpraySettings?.(brush, opts);
    }

    function conversionStatus(brush, target, key, supported, opts, rawCache, dualRoute, fallback, goPaintDual, sprayGroup) {
      opts = opts || {};
      if(opts.pressure===undefined && (opts.pressureMode==='off' || opts.pressureMode==='on')) {
        opts=Object.assign({},opts,{pressure:opts.pressureMode==='on'});
      }
      const adobe = target === 'abr' || target === 'tpl';
      const isPhotoshopAbr = target === 'abr';
      const subPercentAbr = target === 'udongman' ? opts.allowSubOneSpacing !== false : opts.allowSubOneSpacing;
      target = reportTarget(target);
      if (target === 'bru' && key === 'smudgeOn' && deps.cspPaintMix?.(brush))
        return '近似（混色未开启，保留强度以便在画世界手动开启，空白层可正常落笔）';
      if (target === 'gobrush' && key === 'dualOn') return goPaintDualStatus(goPaintDual);
      const nativeGimpSize = (target === 'gbr' || target === 'gih') && nativeGimpTipFits(brush, opts.maxTipSize ?? opts.tipSize);
      const cachedRaw = rawCache && rawCache.has(brush) ? rawCache.get(brush) : undefined;
      const raw = cachedRaw === 'patch' ? false : (cachedRaw !== undefined ? cachedRaw : !opts.forceRebuild && opts.fidelity !== false &&
        (((target === 'brush' || target === 'brushset') && procreate.unchanged(withExportSettings(brush,opts),opts)) ||
         (target === 'abr' && opts.preserveRaw !== false && brush._rawPreset && rawBrushUnchanged(brush,opts)) ||
         (target === 'gobrush' && goPaintRawUnchanged(brush, opts)) ||
         (target === 'painter' && brush._painterRaw && brush._painterRaw.xml && brush._painterRaw.nib && rawBrushUnchanged(brush, opts)) ||
         (nativeGimpSize && target === 'gbr' && brush._rawKind === 'gbr' && brush._rawFile && rawBrushUnchanged(brush, opts)) ||
         // 多帧整管由 keptGihPipes 判定；此处只处理单格原件。
         (nativeGimpSize && target === 'gih' && brush._rawKind === 'gih' && brush._rawGroup && brush._rawGroup.count === 1 && brush._rawGroup.declaredCount === 1 &&
          brush._rawGroupIndex === 0 && (opts.name === undefined || String(opts.name).trim() === brush._rawGroup.name) &&
          rawBrushUnchanged(brush, opts)) ||
         (target === 'myb' && brush._rawMyb && rawBrushUnchanged(brush, opts))));
      if (rawCache && cachedRaw !== 'patch') rawCache.set(brush, raw);
      if (key === 'flowPct' && brush.source === 'krita' && krita.dormantPixelFlow(brush, opts) &&
          (['bru','brush','brushset','abr','gobrush'].includes(target) || isSutTarget(target)))
        return '参数映射（原设定在累积模式不生效，按满流量导出）';
      const sub=brush.dualSubBrush;
      if ((target==='brush'||target==='brushset') && key==='dualOn' && sub && sub._rawArchive && !sub.tip &&
          brush._rawDualTipState===util.brushFingerprint({tip:brush.dualTip})) {
        if(opts.fidelity===false||opts.forceRebuild)return '近似（副笔缺少原图，重建使用计算圆头）';
        if(sub.flipX||sub.flipY)return '未完整写入（副笔缺少内置原图，引用已保留，固定翻转未写出）';
        return '原生副笔引用保留（缺少副笔原图，笔触待验证）';
      }
      const pcTarget = target === 'brush' || target === 'brushset';
      const ibisSpacing = key === 'spacingPct' && brush.source === 'ibispaint';
      const sourceStep = ibisSpacing ? reportNumber(Math.min(30, brush.sizePx), brush.spacingPct / 100, ' px') : undefined;
      const ibisPitch = (ibisSpacing || pcTarget && key === 'sizePx' && brush.source === 'ibispaint') &&
        !['ibispaint','ipv','gobrush','mdp','png'].includes(target)
        ? deps.ibisExportPitch(brush, opts, pcTarget) : undefined;
      if (isPhotoshopAbr && ibisPitch !== undefined) {
        const frame = deps.ibisAbrFrame(brush, ibisPitch, opts);
        if (frame) {
          const step = reportNumber(frame.step, 1, ' px');
          return '近似（源点距约 ' + sourceStep + '，为适配 Photoshop 整数间距，对称裁去部分透明边，保持中心与笔径，短边 ' +
            Math.min(frame.w,frame.h) + ' px，间距 ' + frame.slider + '%，预计点距 ' + step + '）';
        }
      }
      if (ibisPitch !== undefined) brush = {...brush,spacingPct:ibisPitch};
      if (['medibang','mbini'].includes(target) && brush.eraser) {
        const native = target === 'mbini' && brush._medibangEntry;
        if (key === 'eraser') return native && native.type !== 'eraser'
          ? '未映射（保留原生笔刷类型）' : '参数映射（内置圆头橡皮，软硬两档）';
        if (!native || native.type === 'eraser') {
          if (key === 'hardness') return '近似（橡皮只有软硬两档）';
          if (['spacingPct','flowPct','roundness','angle','flipX','flipY'].includes(key)) return '未映射（内置橡皮不使用位图笔尖）';
        }
      }
      if (key === 'textureDepth' && brush.hasTexture && ['texture_png','bs','medibang','mbini','ibispaint','prbr'].includes(target)) {
        if (target === 'prbr') return brush._rawPrbrProps
          ? '近似（保留原纹理设置，核对材质引用）' : '未完整写入（仅纹理强度，未绑定独立材质）';
        if (target === 'bs' && brush.textureDepth === 0) return '未启用（深度为零，使用连续笔尖）';
        if (target !== 'texture_png' && (opts.noTextureBake || (opts.grainBake === false && target !== 'bs')))
          return '未写出（已关闭纹理输出）';
        if (!textureGray(brush)) return '未写出（缺少原纹理图）';
        if (target === 'texture_png') return '原生纹理灰度图（PNG 不包含深度或混合参数）';
        if (target === 'bs') return '近似（脚本以采样点阵模拟纹理，未绑定独立材质）';
        if (target === 'ibispaint') return '配套素材（导出包另附纹理图案 IPV，单图案可能烘焙到笔尖，未自动绑定材质）';
        return '配套纹理 PNG 素材（未自动绑定材质）';
      }
      if (target === 'painter' && key === 'pressureSize') return opts.pressure === false
        ? '按导出设置关闭压感' : '参数映射（XML 大小压感，实际响应待验证）';
      if (target === 'prbr') {
        if (key === 'pressureOpacity') return opts.pressure === false ? '参数映射（按设置关闭压感）'
          : ir.flowResponse(brush)?.gain ? '未映射（目标共用流量压感，优先保留独立流量）'
          : '近似（使用流量压感，连续叠色与整笔不透明度不同）';
        if (key === 'roundness' || key === 'flipX' || key === 'flipY')
          return brush._rawPrbrProps && !brush.tip ? '保留内置笔尖引用，未映射独立形状控件' : '近似（烘入内嵌笔尖，无独立圆度控件）';
        if (key === 'spacingPct') {
          const value = opts.spacingOverride > 0 ? opts.spacingOverride : brush.spacingPct;
          if (value === 0 && brush._rawPrbrProps?.['head-properties']?.spacing === 0)
            return '参数映射（零间距按 0% 写入，实际叠色待核对）';
          if (value > 200 || (value < 0.1 && brush._rawPrbrProps?.['head-properties']?.spacing * 100 !== value))
            return '近似（间距限制为 ' + (value > 200 ? 200 : 0.1) + '%）';
        }
      }
      if (target === 'ibispaint' && (key === 'flowPct' || key === 'opacity') && brush[key] === 0)
        return '参数映射（试画参数写入零，设备是否限制下限待验证）';
      if (target === 'ibispaint' && (key === 'roundness' || key === 'flipX' || key === 'flipY'))
        return '近似（烘入笔尖图像，角度仍由原生字段控制）';
      if ((target === 'gbr' || target === 'gih') && ['sizePx','spacingPct','opacity','flowPct','angle','roundness','scatterPct'].includes(key)) {
        if (raw && brush._gimpTool)
          return opts.gimpPreset ? '原样保留（随附原 .gtp 工具预设）' : '未写入原 .gtp 工具预设（仅保留笔尖文件）';
        if (!raw && opts.gimpPreset && !(target === 'gih' && brush._rawKind === 'gih' &&
            brush._rawGroup && opts.mode !== 'single')) {
          if (sprayGroup) {
            if (key === 'spacingPct')
              return '近似（配套 .gtp 使用粒子组点距 ' + reportNumber(sprayGroup.sizePx * sprayGroup.spacingPct / 100, 1, 'px') + '）';
            if (key === 'sizePx')
              return '近似（.gtp 尺寸为喷幅，粒径和粒子数量固定在组内）';
            if (key === 'scatterPct')
              return '近似（配套 .gtp 整组随机位移，单独使用 GBR 底图会出现平行线。可选 GIH 增加位置变化）';
            if (key === 'angle' || key === 'roundness')
              return '近似（角度和圆度已烘入组内粒子，不再按整组变形）';
          }
          if (brush.source === 'procreate' && (key === 'spacingPct' || key === 'scatterPct')) {
            const gimp = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
              ? require('./gimp.js') : root.BC?.gimp;
            if (gimp?.sparseStampSettings?.(brush, opts))
              return key === 'spacingPct'
                ? '近似（按原始物理点距折算，配套 .gtp 工具预设保留小数）'
                : '近似（按横向位移的均方根折算为径向抖动，位置分布不随笔画转向）';
          }
          if (key === 'flowPct') return '参数映射（配套 .gtp 喷枪流量，关闭定时喷涂，仅随移动出墨）';
          if (key === 'opacity') return '参数映射（选择配套 .gtp 工具预设后应用画笔不透明度）';
          if (key === 'angle') return '参数映射（.gtp 画笔角度按整圈换算至 ±180°）';
          if (key === 'roundness') return brush.roundness < 5
            ? '近似（.gtp 画笔圆度下限按 5% 处理）' : '参数映射（.gtp 纵横比控制纵向缩放）';
          if (key === 'scatterPct') return brush.scatterOn && brush.scatterPct > 0
            ? '近似（.gtp 使用画笔位置抖动，分布和多点数量可能不同）' : '未启用';
          const value = withExportSettings(brush, opts)[key];
          if (!Number.isFinite(value) || value < 1 || value > (key === 'sizePx' ? 10000 : 5000))
            return '近似（.gtp 工具预设使用默认值或限制在 GIMP 可用范围内）';
          return '参数映射（.gtp 工具预设保留小数，单独笔尖仍受像素和整数间距限制）';
        }
      }
      if ((target === 'gbr' || target === 'gih') && brush._rawKind === target &&
          ['hardness','opacity','minSizeRatio','angle','roundness'].includes(key) &&
          (raw || (!nativeGimpSize && rawBrushUnchanged(brush, opts)))) {
        // 原档或仅缩小原生图像时，读端补的中性占位值不算丢了独立参数。
        return '未启用';
      }
      if (raw && (target === 'gbr' || target === 'gih')) {
        if (key === 'spacingPct' && (target === 'gih' ? brush._cellVersion === 1 : util.u32(brush._rawFile, 4) === 1))
          return '未启用';
      }
      if (raw) return '原样保留';
      if (brush.source === 'procreate' && isSutTarget(target)) {
        const status = deps.procreateSutStatus?.(brush, key, opts);
        if (status) return status;
      }
      if (rawCache && rawCache.get(brush) === 'patch') return '原生参数局部更新（原位改写，保留未改动字段）';
      if (key === 'spacingPct') {
        const sp = opts.spacingOverride > 0 ? opts.spacingOverride : brush.spacingPct;
        if (Number.isFinite(sp)) {
          if (target === 'gobrush' && brush.source !== 'gopaint') {
            if (ibisSpacing && Number.isInteger(opts.prop18?.strokeSpacing))
              return '参数映射（使用指定的天生会画间距滑块 ' + opts.prop18.strokeSpacing + '%）';
            if (sp === 0) return '参数映射（连续档 0%，实际点距待验证）';
            const calibrated = goWriter.stampSpacing(brush, opts);
            if (ibisSpacing && calibrated) {
              const pct = gobrush.STAMP_MAX_STEP * (calibrated.slider / 100) ** 2;
              const step = reportNumber(withExportSettings(brush, opts).sizePx, pct / 100, ' px');
              return '近似（爱笔思画源点距约 ' + sourceStep + '，天生会画间距滑块 ' + calibrated.slider +
                '%，按 MatePad 标定估计约 ' + step + (calibrated.capped ? '，已到上限' : '') + '，密集或散布笔迹待核对）';
            }
            if (calibrated) return '近似（按 MatePad 实测点距换算，间距滑块写为' +
              calibrated.slider + '%' + (calibrated.capped ? '，超过约 2.59 倍笔径的上限' : '') + '）';
            const rounded = Math.max(1, Math.min(100, Math.round(sp)));
            if (rounded !== sp) return '近似（天生会画正间距为整数，写为' + rounded + '%）';
            if (ibisSpacing) return '近似（天生会画间距滑块写为 ' + rounded + '%，实际点距待核对）';
          }
          if (isPhotoshopAbr && ibisSpacing && brush.tip?.w && brush.tip.w === brush.tip.h &&
              brush.roundness === 100 && sp > 0 && sp <= 1000 && !(subPercentAbr && sp < 1)) {
            // Photoshop 27.2 applies whole percentages even when a sampled
            // ABR keeps the more precise value for other consumers.
            const stored = Math.max(1, sp), panel = Math.round(stored);
            const step = reportNumber(withExportSettings(brush, opts).sizePx, panel / 100, ' px');
            const from = ibisPitch === undefined ? '' : '爱笔思画源点距约 ' + sourceStep + '，';
            return '近似（' + from + (sp < 1 ? 'ABR 间距下限为 ' : 'ABR 间距 ') + formatSpacingPercent(stored) +
              '，Photoshop 27.2 按 ' + panel + '% 估计，导出点距约 ' + step + '）';
          }
          if (target === 'abr' && subPercentAbr && sp > 0 && sp < 1)
            return '参数映射（写入 ' + formatSpacingPercent(Math.max(0.01, sp)) + '，低于 1% 的间距需核对宿主兼容性）';
          if (target === 'abr' && (sp <= 0 || (!subPercentAbr && sp < 1)))
            return '近似（避免关闭间距，按 1% 写出）';
          if (isSutTarget(target) && sp < 0.1) return '近似（手动间距下限为 0.1%）';
          if (target === 'painter' && sp === 0) return '近似（零间距按 1% 步进写出）';
          if (target === 'sai2' && !brush._sai2ini && sp >= 1 && sp <= 1000 && !Number.isInteger(sp))
            return '近似（散布图案间距取整为' + Math.round(sp) + '%）';
          if (target === 'ibispaint' && (sp < 1 || sp > 500))
            return '近似（爱笔思画间距范围为 1–500%，写为' + (sp < 1 ? 1 : 500) + '%）';
        }
      }
      if (key === 'sizePx' && (target === 'medibang' || target === 'mbini')) {
        const px = withExportSettings(brush, opts).sizePx;
        const width = Math.max(1, Math.min(1000, px));
        if (width !== px && Number.isFinite(px) &&
            !(target === 'mbini' && Number(brush._medibangEntry?.width) === px))
          return '近似（按 PC 版笔径范围限制为' + width + 'px）';
      }
      if (target === 'sai2' && key === 'angle' && Number.isFinite(brush.angle) &&
          !Number.isInteger(brush.angle) && !brush._sai2ini)
        return '近似（散布图案角度取整，保留整圈等价方向）';
      if (isPhotoshopAbr && key === 'hardness' && editableAbrComputedMain(withExportSettings(brush, opts), opts))
        return '参数映射（原生计算主笔硬度可编辑，不生成笔尖位图；笔触待验证）';
      if ((target === 'sut' || target === 'mtd') && (key === 'flipX' || key === 'flipY')) {
        // CSP 没有「固定翻转」字段；带翻转的源会被强制重建，把镜像烘进主笔尖素材像素。
        if (!brush.tip) return '未写出（缺少笔尖图，内置圆形笔尖没有翻转）';
        return '近似（固定翻转已烘焙进主笔尖素材，笔触待验证）';
      }
      if (['brush','brushset','sai2','painter'].indexOf(target) >= 0 && (key === 'flipX' || key === 'flipY')) {
        if ((target === 'brush' || target === 'brushset') && brush._rawArchive && !brush.tip && opts.fidelity !== false && !opts.forceRebuild)
          return '未写出（缺少内置笔尖原图，无法烘焙固定翻转）';
        return '近似（固定翻转已烘焙进笔尖资源，角度/圆度继续使用原生参数；笔触待验证）';
      }
      if (key === 'taperStartLength' || key === 'taperEndLength') {
        if (target === 'bru' && brush.source === 'bru' && Number.isFinite(brush[key])) {
          if (brush[key] < 0 || brush[key] > 8) return '近似（画世界原生长度限于 0–8）';
          return brush.taperOn ? '原生写入（画世界 0–8 刻度）' : '原生写入（保留长度，锥度关闭）';
        }
        if (target === 'bru' && (brush.source === 'image' || brush.source === 'gopaint')) {
          if (!Number.isFinite(bruTaperLength(brush, key === 'taperStartLength'))) return '未启用';
          return '参数映射（按滑块比例近似换为画世界 0–8 刻度，实际笔迹长度待验证）';
        }
        if ((brush.source === 'procreate' && target === 'bru') ||
            (brush.source === 'bru' && (target === 'brush' || target === 'brushset'))) {
          return brush.taperOn ? '近似（起收笔滑块刻度近似；实际笔迹长度、手指和笔的差异待验证）' : '未启用';
        }
      }
      // GIMP 位图写端只存笔尖像素和单元间距。不要套用后面的 Procreate 动态换算说明。
      if (target === 'gbr' || target === 'gih') {
        if (['angle','roundness','flipX','flipY'].indexOf(key) >= 0)
          return '近似（重建时仅将静态几何烘焙进笔尖图，不映射旋转或圆度动态）';
        if (key === 'hardness') {
          if ((brush.tip && (brush.tip.rgba || brush.tip.data)) || hsjModel.isBlankSquareBundledShape(brush))
            return '未写入独立硬度（边缘取决于笔尖图像）';
          return '近似（硬度用于生成圆头边缘，未写入独立硬度参数）';
        }
        if (key === 'opacity') return '未写入画笔不透明度（单独灰度笔尖可按间距估算连续盖印浓度，单击、变压或改间距会有偏差）';
        if (key === 'flowPct' && brush._rawGbrBpp !== 4 && brush.flowPct > 0 && brush.flowPct < 1)
          return '近似（单独灰度笔尖按每印流量降低覆盖率，不能独立调整流量）';
        if (key === 'textureDepth' && brush.hasTexture)
          return opts.noTextureBake || opts.grainBake === false || opts.fidelity === false
            ? '未写出（已关闭纹理烘焙）'
            : '无独立纹理层（部分单笔的逐印颗粒及固定纸纹可合成到笔尖，纹理会随笔尖移动）';
        if (key === 'angleJitterDeg') return brush.angleJitterDeg > 0 ? '未写入角度随机（重建时只处理静态角度）' : '未启用';
        if (key === 'scatterPct') {
          if (brush.scatterOn === false || !(brush.scatterPct > 0)) return '未启用';
          return target === 'gih' && brush.scatterOn
            ? '近似（逐支导出时随机选取偏移副本；超出资源上限时不生成副本）'
            : '未写入位置散布';
        }
        if (key === 'spacingPct') {
          const override = Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0;
          if (target === 'gih') {
            // Read back the output frame. Resource limits and the actual
            // padding can change both its size and its integer percentage.
            const frame = opts.gihFrames?.get?.(brush);
            if (frame?.fixedSpray && frame.toolSpacing > 0)
              return '近似（GIH 帧间距 ' + frame.spacing + '%，配套 GTP 工具预设 ' +
                Number(frame.toolSpacing.toFixed(4)) + '%）';
            if (frame?.spacing > 0 && frame.w > 0 && frame.h > 0)
              return '近似（按 ' + frame.w + '×' + frame.h + ' 像素的单帧写为' + frame.spacing + '%）';
            if (!override && brush.source !== 'gimp' && opts.fidelity !== false &&
                ((brush.scatterOn && brush.scatterPct > 0) || opts.gihDirection === true))
              return '近似（生成多帧时按留边后的尺寸折算间距，取整数百分比）';
          }
          if (!override && brush.spacingPct === undefined) return '近似（未提供间距，默认写为10%）';
          if (!override && !Number.isFinite(Number(brush.spacingPct))) return '近似（间距无效，按导出保护值写为25%）';
          const requested = override ? opts.spacingOverride : Number(brush.spacingPct);
          const actual = Math.max(1, Math.min(1000, Math.round(requested)));
          if (target === 'gih' && brush._cellVersion === 1 && brush._rawGroup?.count === 1 &&
              brush._rawGroup.declaredCount === 1 && !(brush.scatterOn && brush.scatterPct > 0)) {
            if (actual === 10) return '未写入独立间距（v1 默认使用 10%）';
            return (actual === requested ? '参数映射' : '近似') + '（升级为 v2 单元，间距写为' + actual + '%）';
          }
          if (actual !== requested) return '近似（单元间距限 1–1000% 的整数，写为' + actual + '%）';
          return override ? '参数映射（按导出设置写为' + actual + '%）' : '参数映射（单元间距，实际点距待验证）';
        }
      }
      if (target === 'png' && ['sizePx','spacingPct','opacity','pressureSize','pressureOpacity'].indexOf(key) >= 0)
        return '未写入PNG（此项仅能随附在参数说明中，导入图片后需手动设置）';
      if (key === 'angle' && brush.source === 'abr' && ['bru','brush','brushset','sai2','gobrush'].includes(target)) {
        if (brush.dynamicsControlAngle === 7 && withExportSettings(brush, opts).bruRotationMode === 1) {
          return target === 'gobrush' ? '近似（静态角度已烘焙，另写入跟随笔迹方向；实际轨迹待验证）'
            : '参数映射（跟随笔迹方向，实际轨迹待验证）';
        }
        if (brush.dynamicsControlAngle === 6 && brush._rawPreset && brush.bruRotationMode === undefined) {
          return target === 'sai2'
            ? '参数映射（跟随笔迹方向，SAI2 AngleControl=1）'
            : '参数映射（跟随笔迹方向，已真机实绘验证）';
        }
        const abrAngleCode = brush.dynamicsControlAngle;
        if (target === 'bru' && abrAngleCode === 4)
          return '参数映射（BRU 手写笔侧旋 f115=4）';
        if (target === 'bru' && abrAngleCode === 5)
          return '参数映射（BRU 初始方向 f115=2，已真机实绘验证）';
        if (target === 'bru' && [1,3,8].includes(abrAngleCode))
          return '未完整写入（ABR 角度控制码' + abrAngleCode + '在 BRU 无对应控制，保留固定角度）';
        if (target === 'sai2' && abrAngleCode === 3)
          return '参数映射（ABR 钢笔倾斜映射至 SAI2 AngleControl=2，已核对原厂规范）';
        if (target === 'sai2' && [1,2,5,8].includes(abrAngleCode))
          return '未完整写入（ABR 角度控制码' + abrAngleCode + '在 SAI2 无对应控制，保留固定角度）';
        if (target === 'gobrush' && [1,2,3,5,8].includes(abrAngleCode))
          return '未完整写入（ABR 角度控制码' + abrAngleCode + '在 GoPaint 无对应路径旋转，保留固定角度）';
      }
      if (target === 'gobrush' && key === 'angle' && brush.source === 'procreate') {
        const adjusted = withExportSettings(brush,opts);
        const rotation = Number(brush._params?.shapeRotation) || 0;
        const signed = goWriter?.sourcePathRotationPct(adjusted, opts);
        if (signed !== undefined) {
          return '参数映射（天生会画有符号路径旋转 ' + (signed > 0 ? '+' : '') + signed + '%；已真机实绘验证）';
        }
        const secondary = brush.dualOn ? brush.dualSubBrush?._params?.shapeRotation : undefined;
        if (Number.isFinite(secondary) && Math.abs(secondary) > 0.000001 && Math.abs(secondary - 1) > 0.000001) {
          const primaryAlsoLost = Math.abs(rotation) > 0.000001 && Math.abs(rotation - 1) > 0.000001;
          return primaryAlsoLost
            ? '未完整写入（主笔和副笔的部分或反向方向跟随未写入）'
            : '未完整写入（副笔的部分或反向方向跟随未写入）';
        }
      }
      if (target === 'gobrush' && (key === 'angle' || key === 'roundness') && goPaintEditableForeignTip(brush, opts))
        return '参数映射（固定几何写入天生会画图表，不烘焙笔尖；实际方向、比例与动态待验证）';
      if (target === 'gobrush' && brush.source === 'gopaint' && brush.gopaintProps && brush.gopaintPropBase) {
        // 原生 GoPaint 的固定翻转是独立原生字段（shapeFlipY/X），角度/圆度仍由图表表达。
        if (key === 'angle' || key === 'roundness')
          return '参数映射（天生会画原生旋转角或压缩量；翻转组合的实际笔触与顺序待原生验证）';
        if (key === 'flipX' || key === 'flipY')
          return '参数映射（天生会画原生' + (key === 'flipX' ? '水平翻转 shapeFlipY' : '垂直翻转 shapeFlipX') + '开关，实际笔触待原生验证）';
        if (key === 'hardness') return '未写入独立硬度（边缘由笔尖图像决定）';
      }
      if (target === 'gobrush' && key === 'angle' && brush.source === 'procreate' && brush._params?.shapeAzimuth)
        return '参数映射（静态几何已烘焙进笔尖图；原生手写笔方位角已写入天生会画方位角开关）';
      if (['png','gobrush','medibang','mbini'].indexOf(target) >= 0 && ['angle','roundness','flipX','flipY'].indexOf(key) >= 0)
        return '近似（静态几何已烘焙进笔尖图，旋转/圆度动态未等价写入）';
      if (target === 'bru' && (key === 'colorDynamicsOn' || key === 'colorJitterVal') &&
          brush.source === 'procreate' && brush.colorDynamicsOn !== false && brush._params &&
          (brush._params.dynamicsJitterDarkness > 0.001 || brush._params.dynamicsJitterStrokeDarkness > 0.001))
        return '近似（随机变暗与变亮共用一个亮度幅度，不保留只变暗的方向）';
      if (key === 'colorDynamicsOn' && brush.colorDynamicsOn && brush.source === 'procreate' &&
          adobe && brush._params) {
        const p = brush._params, notes = [];
        if (brush.dynamicsControlColor === undefined && p.dynamicsTiltSecondaryColor > 0.01)
          notes.push(opts.pressure !== false && p.dynamicsPressureSecondaryColor > 0.01
            ? '前背景色只能选一个控制源，保留压力，未保留倾斜' : '副色倾斜幅度折算为前背景色最小值');
        if (p.jitterStrokeSecondary > 0.001 && brush._rawNormalized &&
            brush.colorJitterFgBg === brush._rawNormalized.colorJitterFgBg)
          notes.push(p.jitterSecondary > 0.001 ? '逐笔尖和整笔副色抖动合并，取较强一档' : '整笔副色抖动按滑块强度换算');
        if (notes.length) return '近似（' + notes.join('，') + '）';
      }
      if (key === 'colorDynamicsOn' && pcTarget && brush.source === 'abr' && brush.colorDynamicsOn &&
          brush.dynamicsControlColor === 3 && Number.isFinite(brush.colorMinRatio) &&
          brush.colorMinRatio >= 0 && brush.colorMinRatio < 1 && opts.referenceFrame !== 'legacy')
        return '近似（前背景色最小值折算为倾斜副色幅度，倾斜响应待实绘核对）';
      if (key === 'colorDynamicsOn' && brush.colorDynamicsOn && brush._kritaColorClocks &&
          brush.colorPerTip === brush._kritaColorClocks.perTip) {
        if (target === 'bru' || target === 'abr')
          return '近似（目标只支持一种随机频率；保留各轴强度，频率统一为' +
            (brush.colorPerTip ? '逐笔尖' : '逐笔触') + '随机）';
        if (target === 'brush' || target === 'brushset')
          return '参数映射（保留各轴的随机频率；笔迹等效待验证）';
      }
      if (target === 'kbundle' && (key === 'sizeJitterPct' || key === 'angleJitterDeg')) {
        if (brush.source === 'abr') {
          if (krita.abrTipJitter(brush, key) > 0)
            return key === 'sizeJitterPct'
              ? '近似（Krita 像素画笔使用 Fuzzy 逐笔尖随机大小，与压感合用时响应可能不同）'
              : '近似（PS 的角度随机百分比转为 Krita 逐笔尖 Fuzzy 旋转，其他角度控制未合并）';
          return brush[key] > 0 ? '未写入（源动态未启用或范围不支持）' : '未启用';
        }
        const native = brush._rawXml && opts.fidelity !== false && !opts.forceRebuild;
        if (!native) {
          if (key === 'sizeJitterPct' && krita.pixelTipSizeJitter?.(brush) > 0)
            return '近似（Krita 像素画笔使用 Fuzzy 逐笔尖随机大小，与压感合用时响应可能不同）';
          if (key === 'angleJitterDeg' && krita.pixelTipMotion?.(brush)?.angle > 0)
            return '近似（角度随机转为 Krita 逐笔尖 Fuzzy 旋转，实际分布待核对）';
        }
      }
      if (target === 'gobrush' && key === 'angleJitterDeg' && opts.scatter === undefined &&
          opts.prop18?.shapeScatter === undefined && goWriter.stampRotation(brush) !== undefined)
        return '近似（按 MatePad 随机旋转刻度换算，形状散布 ' + goWriter.stampRotation(brush) + '%，位置抖动另计）';
      if (target === 'gobrush' && key === 'opacity' && brush.source !== 'gopaint' && !opts.prop18)
        return '近似（按 MatePad 实测在不透明度上下限之间换算工具栏位置，实际压感待验证）';
      if (target === 'kbundle' && key === 'hardness') {
        const mode = krita.bundleHardnessMode(brush.source === 'abr' ? withExportSettings(brush, opts) : brush, opts, brush);
        if (mode === 'image') return '未写入独立硬度（采样笔尖边缘由图像决定）';
        if (mode === 'unmapped') return '未写入独立硬度（原预设缺少可修改的硬度字段）';
        return '近似（映射至自动笔尖的边缘渐变，实际笔迹待验证）';
      }
      if (key === 'minSizeRatio' && target === 'kbundle' && (!brush.paintop || brush.paintop === 'paintbrush')) {
        if (!pressureSizeOn(brush) || opts.pressure === false) return '未启用';
        if (brush._rawXml && opts.fidelity !== false && !opts.forceRebuild) {
          const pixel = brush._rawParsedFlags && brush._rawParsedFlags.pixelSize;
          if (pixel && pixel.floor === brush.minSizeRatio) return '未单独写入（沿用原生尺寸曲线）';
          return '近似（原生尺寸曲线编辑，明确曲线优先）';
        }
        if (krita.sensorPointsFor(brush, 'Size')) return '近似（优先采用源曲线，不另写最小值）';
        return '参数映射（Krita 尺寸压感曲线起点，笔触待验证）';
      }
      if (target === 'kbundle' && (key === 'minOpacityRatio' || key === 'colorDynamicsOn')) {
        // 与 Krita 写端共用源曲线优先级和随机分量筛选，不按总开关推断四路全部生效。
        const native = brush._rawXml && opts.fidelity !== false && !opts.forceRebuild;
        if (key === 'minOpacityRatio') {
          if (!brush.pressureOpacity || opts.pressure === false) return '未启用';
          if (native) return '未单独写入（沿用原生不透明度曲线）';
          if (krita.sensorPointsFor(brush, 'Opacity')) return '近似（优先采用源曲线，不另写最小值）';
          const min = brush.minOpacityRatio;
          if (!Number.isFinite(min) || min < 0 || min > 1) return '未写出（下限超出有效范围）';
          return '参数映射（Krita 不透明度压感曲线起点，笔触待验证）';
        }
        if (native) return '未单独写入（沿用原生颜色设置）';
        const axes = krita.colorJitterSensors(brush);
        if (!axes.length) return '未写出（仅支持像素画笔的随机色相、饱和度、亮度和前背景色，未映射压力等驱动）';
        const labels = { h: '色相', s: '饱和度', v: '亮度', Mix: '前背景色' };
        const scopes = [true, false].map(perTip => {
          const group = axes.filter(a => a.perTip === perTip);
          return group.length ? (perTip ? '逐笔尖' : '逐笔触') + '随机：' + group.map(a => labels[a.key]).join('、') : '';
        }).filter(Boolean);
        const collapsed = axes.some(a => a.collapsed) ? '；双频副色仅保留较强一档' : '';
        return '近似（' + scopes.join('；') + collapsed + '；未映射压力等驱动，笔触待验证）';
      }
      if (target === 'kbundle' && ['roundness','flipX','flipY'].indexOf(key) >= 0 &&
          !(brush._rawXml && opts.fidelity !== false && !opts.forceRebuild) && brush.tip)
        return key !== 'roundness' ? '近似（采样笔尖翻转已烘焙，角度由原生字段表达）'
          : brush.paintop === 'colorsmudge' ? '近似（采样涂抹笔尖圆度已烘焙）'
          : brush.roundness < 5 ? '近似（采样笔尖 Ratio 最小按 5% 写出）'
          : '参数映射（采样笔尖 Ratio 控制纵向缩放，独立于角度）';
      if (target === 'abr' && (key === 'flipX' || key === 'flipY')) return '参数映射（PS笔尖翻转字段，笔触待验证）';
      if (['medibang','mbini'].includes(target) && key === 'flowPct' && Number.isFinite(brush.flowPct)) {
        if (target === 'mbini' && brush._medibangEntry && !/^bitmap$/i.test(brush._medibangEntry.type))
          return '未映射（保留原生笔刷类型）';
        if (target === 'mbini' && !brush.eraser && brush.source !== 'medibang' && brush.source !== 'mdp')
          return '近似（逐印章流量烘焙进笔尖透明通道，非独立滑块。纯白色遮罩按黑色笔尖保存，避免落笔空白）';
        return '近似（逐印章流量烘焙进笔尖透明通道，非独立滑块）';
      }
      if (['medibang','mbini'].indexOf(target) >= 0 && key === 'spacingPct') {
        const entry = target === 'mbini' && brush._medibangEntry;
        if (entry && !/^bitmap$/i.test(entry.type)) return '未映射绘图间隔（保留原类型选项）';
        const sp = opts.spacingOverride > 0 ? opts.spacingOverride : brush.spacingPct;
        if (entry && !(opts.spacingOverride > 0) && Number(entry.option) === sp)
          return '原样保留（绘图间隔 ' + sp + '）';
        const step = Math.max(2, Math.min(100, Math.round(Number.isFinite(sp) ? sp : 5)));
        return (step === sp ? '参数映射' : '近似') + '（位图绘图间隔 ' + step + '%，编辑器范围 2–100%）';
      }
      if (target === 'gobrush' && key === 'textureDepth' && brush.hasTexture) {
        if (opts.noTextureBake === true) return '未写出（已关闭纹理输出）';
        if (opts.grainMode === 'tip') return '近似（按选项用笔尖生成纹理，未保留独立原纹理）';
        if (usesBruDabTexture(brush, opts) && brush.textureInverted && !brush._nativeArchiveBackup &&
            !brush._carriedProcreateGrain && !brush.bruShapeInverted && textureGray({...brush, textureInverted:false})?.gray.some(Boolean))
          return '近似（画世界逐笔尖纹理按正相并入笔尖，不再重复施加纹理，动态深度待实绘核对）';
        return textureGray(brush) ? bruGrainDifference(brush, target) || '近似（真实grain图已写入，比例/混合/压力动态待标定）' : '未写出（缺少原纹理图，已关闭纹理层）';
      }
      if (target === 'painter' && key === 'textureDepth' && brush.hasTexture) return '未完整写入（只有XML深度，未打包独立Painter材质）';
      if (target === 'sut' || target === 'mtd') {
        if (key === 'textureDepth' && brush.hasTexture) return textureGray(brush)
          ? bruGrainDifference(brush, target) || '近似（纹理已写入独立素材，强度/比例及混合需目标软件核对）' : '未写出（缺少可读纹理图）';
        if (key === 'dualOn') return '未完整写入（副笔参数已写入，副笔尖使用内置圆形）';
        if (key === 'taperStartLength' || key === 'taperEndLength') {
          return (brush.source === 'csp' || brush.source === 'mtd')
            ? '参数映射（CSP 像素长度，实际笔触待验证）'
            : '近似（按源数值写入 CSP 像素长度，非 CSP 源单位未换算，实际笔触待验证）';
        }
        if (key === 'scatterPct') {
          if (!(brush.scatterOn && Number(brush.scatterCount) > 1 && Number(brush.scatterPct) > 0)) return '未启用';
          return '近似（按笔径百分比换算为 BrushSpraySize，实际散布范围待验证）';
        }
        if (key === 'scatterCount') {
          if (!(brush.scatterOn && Number(brush.scatterCount) > 1)) return '未启用';
          return '参数映射（写入 BrushSprayDensity，实际数量待验证）';
        }
        if (key === 'sizeJitterPct') {
          const dormant = brush.source === 'abr' && brush._rawPreset && brush.dynamicsControlSize == null;
          if (!dormant && Number(brush.sizeJitterPct) > 0)
            return '近似（写入 BrushSizeEffector 随机大小，实际笔触待验证）';
          return brush.sizeJitterPct > 0 ? '未写入（源形状动态未启用）' : '未启用';
        }
        if (key === 'angleJitterDeg') {
          const deg = Number(brush.angleJitterDeg) || 0;
          if (!(deg > 0)) return '未启用';
          const dormant = brush.source === 'abr' && brush._rawPreset && brush.dynamicsControlAngle == null;
          const nativeRandom = !!brush._cspStroke?.randomTip;
          const hasTip = !!(brush.tip && brush.tipSource !== 'grain');
          if (!dormant && (nativeRandom || (hasTip && !brush.dualOn && !brush.cspRibbon && !(brush.scatterOn && Number(brush.scatterCount) > 1))))
            return '近似（写入 BrushRotationRandomScale 随机旋转，与方向跟随互斥时以写端为准）';
        }
      }
      if (key === 'sizePx' && target === 'gobrush') return '近似（按300dpi真机标定换算，尺寸百分比取整；其他DPI和真实压感笔迹待复测）';
      if (key === 'colorDynamicsOn' && target === 'bru' && brush.source === 'procreate' &&
          brush._params && brush._params.dynamicsPressureSecondaryColor > 0.001) {
        return opts.pressure === false ? '参数映射（按导出设置关闭压力副色）'
          : '近似（副色强度写入颜色压力，源压力曲线未映射）';
      }
      if (key === 'spacingPct' && target === 'bru') {
        const override = opts.spacingOverride > 0 ? opts.spacingOverride : undefined;
        const changes = [];
        const reportSpacing = (label, spacing) => {
          const value = override === undefined ? spacing : override;
          if (value === 0) {
            const layer = label === '主笔' && brush.source === 'procreate' && brush.hasTexture
              ? bruIndependentTexture(brush, bruReportOptions(opts)) : null;
            const auto = label === '主笔' ? hsjModel.autoLineSpacing(brush, BRU_AUTO_SPACING_PCT, layer) : BRU_AUTO_SPACING_PCT;
            changes.push(label + '自动间距按' + auto + '%写出');
          }
          else if (value > 0 && value < BRU_MIN_SPACING_PCT) {
            changes.push(label + '间距按当前BRU写出下限设为' + BRU_MIN_SPACING_PCT + '%');
          }
        };
        reportSpacing('主笔', brush.spacingPct);
        if (override === undefined) {
          const stamp = procreate.stampForBru(brush, undefined, bruReportOptions(opts));
          if (stamp.canvasPitch) return '参数映射（按原直径比例保留整幅笔尖的点距）';
          if (stamp.spacingPct > brush.spacingPct)
            changes.push('按印章有效宽度折算为' + formatSpacingPercent(stamp.spacingPct) + '，实际点距待验证');
        }
        if (brush.source !== 'bru' && !brush._bruExtra) {
          const requested = override ?? brush.spacingPct;
          const size = withExportSettings(brush, opts).sizePx;
          const adjusted = hsjModel.spacingForBrushSize(requested, size);
          if (requested >= BRU_MIN_SPACING_PCT && adjusted > requested)
            changes.push('为保留笔径，主笔间距提高到' + formatSpacingPercent(adjusted));
        }
        const nativeDual = dualRoute !== 'bake' && dualRoute !== 'main' &&
          (opts.embedSubTip === true || opts.bruEmbed === true || opts.dualPair !== false);
        if (nativeDual && brush.dualOn && brush.dualTip) {
          const info = resolveDualInfo(brush);
          reportSpacing('副笔', info.spacing === undefined ? brush.spacingPct : info.spacing);
        }
        if (changes.length) return '近似（' + changes.join('，') + '）';
      }
      if (key === 'spacingPct' && ['kbundle','sai2','myb'].indexOf(target) >= 0 && !(target === 'kbundle' && brush._rawXml && opts.fidelity !== false && !opts.forceRebuild)) {
        const spacing = opts.spacingOverride > 0 ? opts.spacingOverride : brush.spacingPct;
        if (target === 'kbundle' && spacing < 2) return '近似（Krita 加载时将低于 2% 的间距提高至 2%，预设文件值与实际点距可能不同）';
        if (target === 'myb' && spacing < 0.25)
          return spacing > 0 ? '近似（按基准半径写为' + formatSpacingPercent(Math.max(0.125, spacing)) + '，轻压时点距可能变化）'
            : '近似（零间距按 1% 步进写出）';
        const min = target === 'kbundle' ? 0.1 : target === 'myb' ? 0.125 : 1;
        const max = target === 'kbundle' ? 500 : target === 'myb' ? 200 : 1000;
        if (spacing < min || spacing > max) return '近似（间距超出当前写端范围，已限制为' + min + '–' + max + '%）';
      }
      if (brush.source === 'procreate' && target !== 'brush' && target !== 'brushset') {
        if (key === 'angle') {
          const native=brush._params||{}, rotation=Number(native.shapeRotation)||0;
          const adjusted=withExportSettings(brush,opts),before=brush._rawNormalized;
          if (before && (brush.bruRotationMode!==before.bruRotationMode || brush.dynamicsControlAngle!==before.dynamicsControlAngle)) {
            if (adjusted.bruRotationMode===1) return '参数映射（按修改开启完整方向跟随）';
            if (!adjusted.bruRotationMode && !adjusted.dynamicsControlAngle) return '参数映射（按修改关闭方向跟随）';
          }
          if (native.shapeAzimuth) {
            if (target === 'bru') return '参数映射（原生手写笔方位角已写入画世界「手写笔方向」）';
            if (['gopaint', 'gobrush', 'gopaint_set'].includes(target)) return '参数映射（原生手写笔方位角已写入天生会画方位角开关）';
            if (target === 'kbundle' || target === 'kpp') return '近似（原生手写笔方位角已写入 Krita 倾斜方向 ascension，笔触待验证）';
            if (target === 'myb') return '近似（原生手写笔方位角已写入 MyPaint tilt_ascension，笔触待验证）';
            if (target === 'sai2') return '近似（原生手写笔方位角已写入 SAI2 倾斜角度控制 AngleControl=2，笔触待验证）';
            return '未完整写入（原生手写笔方位角未映射，未替换为笔迹方向）';
          }
          if (Math.abs(rotation)>0.000001 && Math.abs(rotation-1)>0.000001) return '未完整写入（部分或反向方向跟随未映射，保留固定朝向）';
          if (Math.abs(rotation-1)<0.000001) return '参数映射（完整跟随笔迹方向；原生轨迹效果仍需复测）';
        }
        if (key === 'opacity') return '近似（原生上下限插值；压力流量与叠色渲染未完全映射' + (target === 'bru' && opts.bruDensity === 'auto' ? '；已开启浓度归一' : '') + '）';
        if (key === 'spacingPct') return '近似（保留间距滑块；原生采样步长含最小偏移，实际点距待标定）';
        if (key === 'scatterPct' && brush.scatterPct > 0) return '近似（原生径向采样；位置散布幅度仍待目标引擎标定）';
        if (key === 'angleJitterDeg') return '近似（原生弧度范围已换算；目标角度上限与随机分布不同）';
        if (key === 'countJitterPct' && brush.countJitterPct > 0) return '近似（原生随机额外数量后加基础笔尖；目标数量分布不同）';
      }
      if (key === 'angle' && (target === 'brush' || target === 'brushset') && brush.source !== 'procreate' &&
          ((brush.dynamicsControlAngle && brush.dynamicsControlAngle!==6) || (brush.bruRotationMode && brush.bruRotationMode!==1 && brush.bruRotationMode!==5))) return '未完整写入（当前Procreate重建只映射完整方向跟随与手写笔方位角，其余角度控制仍需适配）';
      if (key === 'opacity' && (target === 'brush' || target === 'brushset') && brush.opacity < 0.01) return '近似（Procreate原生不透明度计算最低1%，不能视为完全透明）';
      if ((target === 'brush' || target === 'brushset') &&
          (key === 'roundness' || key === 'minSizeRatio' || key === 'pressureSize')) {
        const adjusted = withExportSettings(brush, opts);
        if (key === 'minSizeRatio' && brush.source === 'abr' && !pressureSizeOn(adjusted)) return '未启用';
        const geometry = procreate.abrPressureGeometry(adjusted);
        if (geometry) {
          if (key === 'roundness') return '近似（已把最小直径折入笔压强度，保留名义圆度；动态笔触待实绘）';
          if (key === 'minSizeRatio') return '近似（以笔压强度保留轻压直径比例，非尺寸滑块下限）';
          if (geometry.strength === 0) return '参数映射（最小直径为 100%，保持恒定直径，不启用尺寸笔压）';
        }
        if (key === 'roundness' && adjusted.source === 'abr' && adjusted.roundness === 0 &&
            adjusted.pressureSize && adjusted.dynamicsControlSize === 2 && adjusted.sizePx * adjusted.minSizeRatio > 1 &&
            (adjusted.minSizeRatio < .95 || adjusted.minSizeRatio === 1))
          return '近似（PS 零圆度细线使用 1 像素短轴下限，长轴保留尺寸压感，实际笔迹待验证）';
        if (key === 'roundness' && pressureSizeOn(adjusted) && adjusted.roundness < (adjusted.minSizeRatio || 0) * 100)
          return '近似（Procreate尺寸下限限制最小圆度，无法完全压扁）';
      }
      if (target === 'myb' && key === 'angleJitterDeg' && brush.source !== 'mypaint') {
        return ir.rotationHalfRange(brush) > 0.5 ? '近似（笔尖角度随机）' : '未启用';
      }
      if (target === 'myb' && key === 'flowPct' && Number.isFinite(brush.flowPct) &&
          (!brush._rawMyb || brush._mybFlowEditable))
        return '参数映射（opaque_multiply 控制逐印章流量，叠色与整笔不透明度上限受引擎影响）';
      if (target === 'myb' && key === 'roundness' &&
          (brush.roundness < 5 || brush.roundness > 100))
        return '近似（MyPaint 椭圆比对应的可表达圆度约 5–100%，已限制为 ' +
          Math.max(5, Math.min(100, brush.roundness)) + '%）';
      if (target === 'myb' && key === 'minSizeRatio' &&
          brush.minSizeRatio > 0 && brush.minSizeRatio < 1e-6)
        return '近似（MyPaint 以 1e-7 极小半径表示 0 下限，读回按 0 处理）';
      if (key === 'sizePx' && ['gbr','gih','bru','sai2','myb'].indexOf(target) >= 0) {
        const requested = withExportSettings(brush, opts).sizePx;
        if (target === 'bru') {
          const bruMax = hsjModel.BRU_MAX_SIZE_PX;
          if (requested < 1 || requested > bruMax) return '近似（当前BRU转换写端限制1–' + bruMax + 'px，实际为' + Math.max(1, Math.min(bruMax, requested)) + 'px；未据写端常量推定原生上限）';
        }
        if (target === 'gbr' || target === 'gih') {
          const limit = Math.max(1, Math.min(2048, opts.maxTipSize || opts.tipSize || 2048));
          const actual = Math.max(1, Math.min(limit, Math.round(requested)));
          if (target === 'gih' && brush.scatterOn && brush.scatterPct > 0)
            return '近似（笔尖为' + actual + 'px，生成散布副本时单元会扩大，显示尺寸包含留白）';
          if (actual !== requested) return '近似（受笔尖最大边长' + limit + 'px及整数像素限制，当前单笔资源为' + actual + 'px）';
        }
        if (target === 'sai2' && (opts.sai2Native || opts.sai2Profile) && Number.isFinite(requested)) {
          const active = Math.max(1, Math.min(50000, Math.round(requested * 10))) / 10;
          return (active === requested ? '参数映射' : '近似') + '（原生工具当前笔径 ' + active + 'px，散布图案尺寸另设）';
        }
        if (target === 'sai2' && requested >= 1 && requested <= 5000 && !Number.isInteger(requested) && !brush._sai2ini)
          return '近似（散布图案尺寸取整为' + Math.round(requested) + 'px，工具直径另设）';
        if (target === 'sai2' && requested > 5000) return '近似（SAI2 写端上限 5000px，实际写为 5000px）';
        if ((target === 'sai2' || target === 'myb') && requested < 1) return '近似（当前写端最小尺寸1px）';
      }
      if ((key === 'scatterPct' || key === 'angleJitterDeg') &&
          ['abr','brush','brushset','bru','kbundle','ipv'].includes(target)) {
        const movement = gobrush.scatterForExport(brush, opts);
        if (movement && key === 'scatterPct') return movement.scatterOn
          ? '近似（线条抖动按实测曲线折算为 ' + Number(movement.scatterPct.toFixed(2)) + '% 位置散布）'
          : '位置散布未启用（形状散布属于随机旋转）';
        if (movement && key === 'angleJitterDeg' && target !== 'kbundle') return movement.angleJitterDeg
          ? '近似（随机旋转范围约 ±' + Number(movement.angleJitterDeg.toFixed(2)) + '°）' : '随机旋转未启用';
      }
      if (key === 'spacingPct' && ['abr','brush','brushset','bru','kbundle','gbr','gih','sut'].includes(target)) {
        const pitch = gobrush.stampDistancePct(brush, opts);
        if (pitch !== undefined) return '近似（天生会画间距滑块 ' + brush.spacingPct +
          '%，按实测折算为笔径的 ' + Number(pitch.toFixed(2)) + '%，目标软件可能取整）';
      }
      if ((key === 'sizePx' || key === 'spacingPct') && (target === 'brush' || target === 'brushset')) {
        const adjusted = withExportSettings(brush, opts);
        const spacing = procreate.plotSpacingForBrush(adjusted);
        const limit = 256 * (1 + 15 * Math.min(1, spacing / 0.02));
        if (key === 'sizePx' && adjusted.sizePx > limit) return '近似（超过Procreate当前间距下的尺寸上限，已缩小至上限）';
      }
      if (key === 'eraser' && target === 'kbundle' && brush.eraserAmount > 0 && brush.eraserAmount < 1) return '近似（连续橡皮强度映射为橡皮开关）';
      if (target === 'sai2' && (key === 'smudgeOn' || key === 'wetEdgesOn') && brush[key] === true &&
          !(Number(key === 'smudgeOn' ? brush.smudgeAmount : brush.wetEdgesAmount) > 0))
        return '未写出（已开启但强度为 0；SAI2 只按强度写入 blend/water=0，回读为关闭）';
      if (target === 'sai2' && opts.sai2Native && key === 'opacity')
        return '原生工具浓度（实绘验证与逐印章流量相乘）';
      if (target === 'sai2' && opts.sai2Native && key === 'flowPct')
        return '原生散布流量（实绘验证 30% 流量与 60% 工具浓度叠加约为 18%）';
      if (target === 'sai2' && opts.sai2Native && ['minSizeRatio','minOpacityRatio','hardness','pressureSize','pressureOpacity'].includes(key))
        return '原生散布工具近似映射（.saitdat，待实绘核对）';
      if (target === 'sai2' && ['opacity','minSizeRatio','minOpacityRatio','hardness','pressureSize','pressureOpacity','smudgeOn','wetEdgesOn','smoothingStrength'].indexOf(key) >= 0) return opts.pressure === false && (key === 'pressureSize' || key === 'pressureOpacity')
        ? '兼容参数（按导出设置关闭压感；写进包内 SAI2参数记录.txt，不是新版原生工具预设）'
        : '兼容参数（写进包内 SAI2参数记录.txt，需在SAI2工具里设置；不是新版原生工具预设）';
      if (target === 'sai2' && key === 'flowPct') return '参数映射（写入散布INI的Density与参数记录的bfval，已实绘验证逐印章流量叠色）';
      if (target === 'sai2' && brush.scatterOn === false && ['scatterCount','countJitterPct'].indexOf(key) >= 0) return '未启用';
      if (target === 'sai2' && key === 'scatterCount' && brush.scatterOn !== false && Number.isFinite(Number(brush.scatterCount))) {
        const requested = Number(brush.scatterCount);
        const written = Math.max(1, Math.min(20, Math.round(requested || 1)));
        if (written !== Math.round(requested)) return '近似（SAI2 散布数量限 1–20，实际写为 ' + written + '）';
      }
      if (target === 'sai2' && key === 'scatterPct' && brush.scatterOn !== false &&
          Number.isFinite(Number(brush.scatterPct)) && Number(brush.scatterPct) > 1000)
        return '近似（SAI2 散布上限 1000%，实际写为 1000%）';
      if (target === 'sai2' && (key === 'sizeJitterPct' || key === 'roundnessJitterPct') &&
          Number.isFinite(Number(brush[key])) && Number(brush[key]) > 100)
        return '近似（SAI2 写端上限 100%，实际写为 100%）';
      if (key === 'scatterCount' && (target === 'brush' || target === 'brushset') && brush.scatterCount > 16) return '近似（目标写端最多16个笔尖，数量已限制为16）';
      if (target === 'sai2' && key === 'angleJitterDeg') return '参数映射（转换为SAI2角度随机百分比，100%=±180°已实绘验证）';
      if (target !== 'sai2' && key === 'roundness' && brush._sai2AspectOriginalTip) return '近似（原始横扁宽高比已烘焙进笔尖，像素取样存在舍入）';
      if (key === 'smudgeOn' && target === 'kbundle') {
        // Native Krita fidelity keeps the preset XML (paintopid + ColorRateValue untouched);
        // only the rebuild path drops the engine back to the pixel brush.
        if (brush.source === 'krita' && brush._rawXml && opts.fidelity !== false && !opts.forceRebuild)
          return '原生参数局部更新（保留原生混色/涂抹引擎与 ColorRate）';
        return '未完整写入（当前重建使用像素画笔，未建立专用混色引擎）';
      }
      if (key === 'sizePx' && target === 'bru' && brush.source === 'procreate') return '近似（按Procreate 5.3.8原生尺寸公式换算；画世界至少1px，倾斜/缩放及实际笔迹待真机复核）';
      if (key === 'opacity' && target === 'bru' && brush.source !== 'bru' && opts.bruDensity === 'auto') return '近似（已开启浓度归一，可能调整整体不透明度）';
      if (key === 'scatterPct' && target === 'bru' && brush.source === 'procreate' && brush.scatterPct === 0 && brush.scatterCount > 1) return '参数映射（源位置散布为0，开关用于笔尖数量；旋转散布另写旋转随机）';
      if (key === 'scatterPct' && brush.scatterOn === false) return '未启用';
      if (key === 'scatterCount' && target === 'kbundle') {
        // Krita has no scatter-count parameter (only ScatterValue/PressureScatter/Scattering/Axis*).
        if (!(Number(brush.scatterCount) > 1)) return '未启用';
        return '未完整写入（Krita 无散布数量参数，ScatterValue 控制位置偏移，实测提高 Count 不会等比增加墨量）';
      }
      if (key === 'angleJitterDeg' && target === 'abr' && brush.source === 'bru') {
        const subJitter = brush.dualOn && sub && sub.angleJitterDeg > 0;
        if (brush.angleJitterDeg > 0) {
          return '近似（按画世界 180° 对应 PS 50% 换算，最高 100%，随机分布可能不同' +
            (subJitter ? '；副笔独立旋转随机未写入' : '') + '）';
        }
        if (subJitter) return '未完整写入（副笔独立旋转随机未写入，主笔保持关闭）';
      }
      if (key === 'angleJitterDeg' && target === 'bru' && brush.source === 'abr') {
        const unsupported = [1,3,8].indexOf(brush.dynamicsControlAngle) >= 0;
        if (!brush.angleJitterDeg && !unsupported) return '参数映射（无角度随机，旋转方式按已知控制源写入）';
        return '近似（PS角度随机每 1% 换算为 BRU 3.6°，上限 180°' + (unsupported ? '；源角度控制未映射，未强制跟随笔迹' : '；旋转方式按已知控制源映射') + '，实际笔迹待验证）';
      }
      if(opts.pressure===false && ['abr','brush','brushset','myb','kbundle','sai2','bru'].indexOf(target)>=0 &&
          (key==='pressureSize' || key==='pressureOpacity')) return '参数映射（按导出设置关闭压感）';
      if(supported && opts.fidelity!==false && !opts.forceRebuild &&
        (((target==='brush'||target==='brushset')&&brush._rawArchive) || (target==='abr'&&opts.preserveRaw!==false&&brush._rawPreset)))return '原生参数局部更新（保留未知字段）';
      if (target === 'myb' && (key === 'dualOn' || key === 'textureDepth')) return '丢失（MyPaint当前仅输出参数化笔尖）';
      if (target === 'abr' && key === 'smudgeOn') {
        if (isPhotoshopAbr && brush.source === 'mypaint' &&
            deps.pureMyPaintSmudge(brush, withExportSettings(brush, opts), opts))
          return '近似（Photoshop 涂抹工具，拖动已有颜色，在空白处不直接出墨，强度按峰值换算）';
        return '丢失（当前转换路径未映射）';
      }
      if (target === 'abr' && key === 'taperOn') {
        if (!brush.taperOn) return '未启用';
        const fade = abrTaperFade(brush);
        if (fade.zeroLength) return '未启用（手指和手写笔的起笔、收笔长度均为零）';
        if (fade.applied && fade.pen)
          return '近似（优先手写笔收笔参数，PS 渐隐从第一印开始按步数衰减，起笔和笔压占用的通道无法同时还原）';
        return fade.applied ? '近似（锥度按 PS 渐隐模拟收笔，笔触待验证）' : '丢失（笔压/倾斜已占用控制源，渐隐无法叠加）';
      }
      if (target === 'abr' && key === 'smoothingStrength') {
        if (!brush.smoothingStrength) return '未启用';
        return '参数映射（PS 原生平滑，CSP 是否读取待验证）';
      }
      if ((target === 'brush' || target === 'brushset') && key === 'flowPct') {
        const pcFlowSource = (plainBruForPc(brush) ||
          (brush.source === 'krita' && brush.paintop === 'paintbrush' && brush._rawXml &&
            brush.dynamicsGlazedFlow === undefined && !brush._rawArchive && !brush._nativeArchiveRestore) ||
          (brush.source === 'csp' && brush._cspStroke && !brush._rawArchive &&
            !brush._nativeArchiveBackup && !brush._nativeArchiveRestore && brush.dynamicsGlazedFlow === undefined) ||
          nativeAbrPcFlow(brush, target) ||
          (['mypaint','painter','prbr','infpainter','gopaint','ibispaint','mtd','sai2'].includes(brush.source) &&
            brush.dynamicsGlazedFlow === undefined && !brush._rawArchive && !brush._nativeArchiveRestore)) &&
          Number.isFinite(brush.flowPct) && brush.flowPct >= 0 && brush.flowPct <= 1;
        if (pcFlowSource) {
          const zeroNote = brush.flowPct === 0 ? '（Procreate 5.4.15 原生 Flow 有「无」端点，导出值 0.0）' : '';
          return '参数映射（静态流量/浓度写入 dynamicsGlazedFlow' + zeroNote + '；不代表流量动态或叠色等效，笔触待验证）';
        }
        return '丢失（流量尚无独立映射）';
      }
      if ((target === 'brush' || target === 'brushset') && key === 'hardness') return '近似（由笔尖图像表现硬度）';
      if (key === 'dualOn') {
        if (fallback) return bruCompactFallbackStatus(fallback);
        if (target === 'abr' && brush.source === 'bru' && abrDualBlendName(brush) === 'linearHeight' &&
            (brush.dualTip || (sub && sub.bruProceduralTip))) {
          if (adobe && opts.referenceFrame !== 'legacy' &&
              !opts.forceRebuild && opts.fidelity !== false)
            return '参数映射（原生线性高度，描边笔触需在目标软件核对）';
          return '近似（线性高度改为实色混合，描边笔触需在目标软件核对）';
        }
        if ((target === 'brush' || target === 'brushset') && brush.source === 'bru' &&
            brush.bruDualBlendMode === 12 && abrDualBlendName(brush) === 'linearHeight' &&
            (brush.dualTip || sub?.bruProceduralTip) && opts.referenceFrame !== 'legacy' && opts.fidelity !== false &&
            !opts.forceRebuild) return '参数映射（线性高度，副笔形状和描边效果需核对）';
        if (!brush.dualTip) return '未完整写入（缺少副笔图像）';
        if (target === 'kbundle' && brush.source === 'krita' && brush._rawXml &&
            brush._rawKritaTips?.maskOn && opts.fidelity !== false && !opts.forceRebuild)
          return '原生蒙版笔刷（保留主副笔尖与蒙版设置）';
        if (target === 'kbundle' && (opts.noDualBake === true || opts.dualBake === false))
          return '丢失（未启用近似合成）';
        if (target === 'kbundle') {
          const mask = krita.abrMask(withExportSettings(brush, opts), opts, brush);
          if (mask) {
            const spacing = mask.count > 1 ? '按每次 ' + mask.count + ' 枚折算间距' +
              (mask.spacingClipped ? '，按软件下限写为 2%' : '') :
              brush.dualBrush.spacing < 2 && !(opts.spacingOverride > 0) ? '间距按软件下限写为 2%' : '间距';
            const mirror = brush.dualBrush.flip ? '，随机翻转近似为水平镜像' : '';
            const buildup = brush.buildUp ? '，使用 Wash 模式，无法还原喷枪计时' : '';
            return '近似（Krita 蒙版笔刷保留独立副笔尖、' + spacing + '、直径比例、散布与混合' +
              (mask.bristle ? '，主笔采用扁形笔尖近似毛丝' : '') + mirror + buildup + '，笔迹待目标软件验证）';
          }
        }
        if (target === 'abr' || target === 'brush' || target === 'brushset') return '原生双笔刷（待目标软件验证）';
        if (dualRoute === 'main') return '丢失（已关闭副笔合成，仅保留主笔）';
        if (dualRoute === 'bake') return '近似（烘焙副笔）';
        if (target === 'bru' && brush.source === 'abr' && brush.dualBrush?.flip &&
            (dualRoute === 'pair' || dualRoute === 'compact')) {
          const route = dualRoute === 'pair' ? '原生双笔刷对' : '原生内嵌副笔尖';
          return '未完整写入（' + route + '，翻转方向未标定，未写入副笔随机翻转）';
        }
        if (dualRoute === 'pair') return '原生双笔刷对（待目标软件验证）';
        if (dualRoute === 'compact') return '原生内嵌副笔尖（待目标软件验证）';
        if (target === 'bru' && brush.source !== 'bru' && !brush._nativeDualFromBru) {
          // 非 BRU 源没有可内嵌的原生链接：makeBruEmbedded 强制 embedSubTip:false（convert.js），
          // 副笔只能静态烘焙；只有上面的 pair 路由（应用层拆对）才会得到原生双笔对。
          // 不能再按 bruEmbed/embedSubTip 选项猜「原生内嵌」，否则报告与写出相反。
          return opts.dualBake === false || opts.noDualBake === true
            ? '丢失（已关闭副笔合成，仅保留主笔）'
            : '近似（副笔静态合成烘焙进笔尖，非独立双笔）';
        }
        if (target === 'bru' && (opts.embedSubTip === true || opts.bruEmbed === true)) return '原生内嵌副笔尖（待目标软件验证）';
        if (target === 'bru' && opts.dualPair !== false) return '原生双笔刷对（待目标软件验证）';
        return opts.dualBake === false ? '丢失（未启用近似合成）' : '近似（烘焙副笔）';
      }
      if (key === 'textureDepth') {
        if (!brush.hasTexture) return '未启用';
        const pixels = brush._rawGrain || brush._grainRgba || brush._patternPixels || brush.grain;
        if (target === 'sai2') {
          if (opts.noTextureBake === true) return '未写出（已关闭纹理输出）';
          const tex = textureGray(brush);
          if (!tex) return '未写出（缺少原纹理图）';
          if (tex.gray && tex.gray.length && tex.gray.every(function (v) { return v === tex.gray[0]; }))
            return '未写出（纹理为纯色图，已跳过 brushtex）';
          if (opts.sai2Native) return '纹理 BMP 与原生引用（条纹样本已验证自动绑定，复杂纹理需核对）';
          return '配套纹理BMP（需在SAI2手动选择纹理，未自动绑定新版工具预设）';
        }
        if (target === 'kbundle') {
          if (opts.noTextureBake === true) return '未写出（已关闭纹理输出）';
          if (!brush._rawXml || opts.forceRebuild || opts.fidelity === false) {
            if (!textureGray(brush)) return '未写出（缺少原纹理图，禁用纹理）';
            if (deps.sparseBurnPaper(withExportSettings(brush, opts), opts))
              return '近似（稀疏双笔的暗纹理由颜色加深改为正片叠底，保留图案和强度，避免小笔径不出墨，大笔径的颗粒对比会变化）';
            if (krita.abrTexture(brush, opts) !== undefined)
              return '近似（已写入纹理灰度图、混合模式与静态强度，逐印覆盖、力度动态和色调差异待核对）';
            return bruGrainDifference(brush, target) || '近似（原纹理灰度图已打包，亮度、对比度和目标纹理引擎待标定）';
          }
        }
        if (target === 'abr') {
          const fullDab = usesBruDabTexture(brush, opts) &&
            (brush._bruDepthAsUi ? brush.textureDepth === 1 : brush.textureDepth === 0);
          if (opts.textureMode === 'pattern') {
            if (opts.noTextureBake !== true && rollingPaperScale(brush) !== undefined)
              return '近似（原滚动纹理跟随笔径，图案周期按导出笔径固定，调节笔径后需另调比例）';
            if (isPhotoshopAbr && brush.source === 'bru' && deps.faintHeightTip(withExportSettings(brush, opts), opts) &&
                textureGray(brush))
              return '近似（小笔径下的稀疏笔尖由高度改为正片叠底，避免不出墨，纹理明暗会变化，需配套图案）';
            if (fullDab && brush.textureInverted && textureGray(brush))
              return '近似（逐笔尖纹理保留为可编辑的反相图案，出墨过淡时可改用烘焙笔尖）';
            return textureGray(brush) ? bruGrainDifference(brush, target) || '参数映射（图案引用，需配套图案验证）' : '未写出（缺少原纹理图，无法生成图案）';
          }
          if (!textureGray(brush)) return '未写出（缺少原纹理图，未伪造纹理）';
          if (fullDab) return '近似（逐笔尖纹理按白色落墨合入笔尖，独立反相、明暗和深度动态不再单独控制）';
          return opts.noTextureBake ? '未完整写入（未烘焙纹理，需配套图案）' : '近似（纹理烘焙进笔尖，不能恢复独立纹理层）';
        }
        if (target === 'brush' || target === 'brushset') {
          if (!pixels) return '未写出（缺少原纹理图，重建时关闭纹理，不生成替代噪声）';
          const raw = opts.fidelity !== false && brush._rawArchive && !opts.forceRebuild;
          if (!raw && usesBruDabTexture(brush, opts)) return '近似（逐笔尖纹理合成到形状，混合和深度动态需实绘核对）';
          return !raw && (opts.noTextureBake === true || opts.grainBake === false)
            ? '未写出（已关闭纹理输出，重建时禁用纹理）' : (!raw && bruGrainDifference(brush, target)) || '参数映射（原纹理图，笔触待验证）';
        }
        if (target === 'bru') {
          if (brush.source !== 'bru') {
            if (!(pixels && opts.noTextureBake !== true)) return '未写出（缺少原图或已关闭烘焙，禁用空纹理避免无墨）';
            const match = bruIndependentTexture(brush, opts);
            if (match?.abrPerTip !== undefined) {
              const layout = match.abrPerTip ? '按每个笔尖设置纹理' : '固定在画布上';
              if (brush.source === 'gopaint') {
                if (!match.abrPerTip && brush.gopaintProps?.grainMode !== 1) {
                  const name = ir.bruGrainCode(brush) === 5 ? '颜色减淡' : '减去';
                  return '近似（保留' + name + '和深度，纹理改为固定在画布上，避免逐笔尖采样无墨，失去跟随移动）';
                }
                return '近似（独立纹理层' + layout + '，使用同名混合，移动、缩放与强度需核对）';
              }
              const blend = brush.textureBlendMode === 'Mltp' ? '正片叠底' : '加深模式近似为正片叠底';
              if (match.noInvert && brush.source === 'abr')
                return '近似（独立纹理层' + layout + '，' + blend + '，反相已写入纹理图，关闭原生反相开关以避免无墨，深浅与叠印仍有差异）';
              return '近似（独立纹理层' + layout + '，' + blend + '，实际深浅与叠印待实绘核对）';
            }
            if (match && match.fromSubGrain) return '近似（主笔颗粒烘入笔尖，副笔颗粒写入固定在画布上的独立纹理层）';
            if (match?.split) return '近似（笔尖半透明区域叠入随印颗粒，笔芯保留固定底纹，非连续滚动）';
            if (match?.perDab) return '实验（已启用每个笔尖设置纹理，按重叠量重算纹理，间距约 ' + Number(match.step.toFixed(2)) + '%；可能改变深浅，非连续滚动）';
            if (match?.dense === 'mist') return '近似（湿喷笔保留独立纹理层并随散布折减湿边上限，无法沿笔触滚动）';
            if (match?.dense === 'screen') return '近似（源纹理缩放为零，按约 5% 周期平铺为独立细网纹，压感优先保留未编辑的笔端锥度）';
            if (match?.dense === 'fine') return '近似（细颗粒按原图取样重排为独立纹理层，近似旋转，不能沿笔触滚动，压感模式优先保留未编辑的笔端锥度）';
            if (match?.dense === 'moving') return '近似（密集移动颗粒保留独立纹理，按笔径估算周期，无法跟随笔触滚动或旋转）';
            if (match?.dense === 'spray' && hsjModel.fixedBurnPaperDepth(brush, match, opts) !== undefined)
              return '近似（固定纸纹保留原图，颜色加深用正片叠底近似，按纸纹灰阶和压力估算深度，实际叠色待实绘核对）';
            if (match?.dense === 'spray') return '近似（喷点保留独立纹理，固定纹理原点，压感优先采用未编辑的笔端收尖，混合与旋转近似）';
            if (match?.fixedPaperFill) return '近似（颗粒原图写入画世界独立纹理层，固定图案保留源深度并关闭随机偏移，周期需实绘核对）';
            if (match?.grainLayer && brush.source === 'procreate' && brush.bruTextureBlendMode == null &&
                !brush._bruExtra && !brush._nativeTexFromBru && opts.referenceFrame !== 'legacy') {
              const mode = hsjModel.isProcreateSubtractGrain(brush) ? '减去按反相正片叠底近似'
                : ir.bruGrainCode(brush) === undefined ? '源混合模式无对应项，按正片叠底近似' : '保留同名混合模式';
              return '近似（独立纹理层固定在画布，' + mode + '，深度和叠印需核对）';
            }
            if (match && match.grainLayer) return '近似（独立纹理层固定在画布，深度按纹理类型调整，实际效果待验证）';
            if (match && match.custom) return '近似（规则网点的原纹理图写入独立纹理；移动方式和缩放仍需实绘核对）';
            if (match) return '参数映射（与画世界内置 ' + match.id + ' 逐像素相同；普通硬边圆可写独立纹理，非圆默认烘焙）';
            return opts.bruTexAsset && opts.bruTexAsset !== 'off'
              ? '近似（烘焙进笔尖 + 画世界内置材质纹理层，材质 id 依赖 App 版本）'
              : '近似（真实纹理烘焙进笔尖，未开启单独纹理层）';
          }
          if (brush._rawBruTexture) return '原生写入（保留内嵌纹理原图）';
          return '未完整写入（当前仅纹理参数）';
        }
      }
      if (!supported) return '丢失（当前转换路径未映射）';
      if (key === 'spacingPct' && ibisPitch !== undefined) return pcTarget
        ? '近似（爱笔思画源点距约 ' + sourceStep + '，已考虑 Procreate 最小步距，实绘待核对）'
        : '近似（按爱笔思画 30 px 基准折算为笔径的 ' + formatSpacingPercent(ibisPitch) + '，目标软件可能取整）';
      if (key === 'scatterPct' && target === 'bru' && brush.source !== 'bru') {
        if (brush.scatterPct === 0) return '参数映射（位置散布强度为0，缩放不改变数值）';
        const scale = opts.scatterScale === undefined ? (brush.source === 'abr' ? hsjModel.abrScatterScale(brush, dualRoute) : 1) : opts.scatterScale;
        return '近似（位置散布×' + scale + '，目标刻度待验证）';
      }
      return '参数映射（笔触待验证）';
    }
  
    /* 生成「参数对比页」HTML（原参数 vs 目标格式支持情况 + 笔尖缩略图），无需外部样本 */
    function sai2ReportFields(fields, target) {
      if (target !== 'sai2') return fields;
      const pct = function (v) { return Math.round(v) + '%'; };
      const ratio = function (v) { return Math.round(v * 100) + '%'; };
      return fields.concat([['数量随机','countJitterPct',pct],['圆度随机','roundnessJitterPct',pct],
        ['前背景色随机','colorJitterFgBg',ratio],['色相随机','colorJitterHue',ratio],['饱和度随机','colorJitterSat',ratio],['亮度随机','colorJitterVal',ratio]]);
    }
  
    // Procreate 的 dynamicsMix 不是 BRU 的混色开关；湿边也可能为了防黑边而关闭。
    // 两个报告入口共用此表。第四项只覆盖报告的源值、状态，不修改原笔或触发导出。
    function reportFields(fields, target, brush, opts, dualRoute, outcome) {
      const drag = ir.abrDragStrength(brush);
      if (drag !== undefined && ((target === 'bru' && brush.bruMixLen === undefined) ||
          target === 'brush' || target === 'brushset')) {
        const status = target === 'bru'
          ? '近似（纯涂抹转为零载墨混色，在已有颜色上拖动，空白处不直接出墨）'
          : '近似（请在 Procreate 的涂抹工具中选择此笔，画笔工具仍会出墨，强度响应待验证）';
        fields = fields.map(f => f[1] === 'smudgeOn'
          ? [f[0], f[1], null, {source:Math.round(drag * 100) + '%', status}] : f);
      }
      if (target === 'gdyn' || target === 'prbr' || brush.source === 'gdyn') {
        const split = ir.separateFlowAxes(brush);
        const gain = ir.flowResponse(brush)?.gain;
        const flow = split.pressureFlow ?? (gain > 0);
        const off = opts?.pressure === false || (opts?.pressure === undefined && opts?.pressureMode === 'off');
        if (split !== brush && !split.pressureOpacity && target === 'gdyn')
          fields = fields.filter(f => f[1] !== 'pressureOpacity');
        if (flow) {
          const status = off ? '参数映射（按导出设置关闭压感）'
            : target === 'gdyn' ? '参数映射（流量压感开关，重建不含原曲线和下限）'
            : target === 'prbr' && gain > 0 ? '近似（写入流量压感及压力下限，响应待验证）'
            : brush.source === 'gdyn' && ['brush','brushset','abr','gobrush','kbundle','bru','sut','mtd'].includes(target)
              ? '近似（由压感开关生成流量响应，原曲线未还原）' : '未映射（无独立流量压感）';
          fields = fields.concat([['流量压感','pressureFlow',() => '开',{source:true,status}]]);
        }
      }
      if (nativeAbrPcFlow(brush, target)) return fields.map(f => f[1] === 'flowPct' ? [f[0], f[1], abrFlowDisplay, f[3]] : f);
      if (target !== 'bru' || brush.source !== 'procreate' || brush._bruExtra || brush._nativeDualFromBru) {
        return sai2ReportFields(fields, target);
      }
      const result = fields.filter(f => f[1] !== 'wetEdgesOn' && f[1] !== 'smudgeOn');
      const dual = !!(brush.dualOn && brush.dualSubBrush);
      function percent(value, threshold) {
        if (!Number.isFinite(value)) return '开';
        const display = Number((value * 100).toPrecision(4));
        // 不能把临界值下方的数显示成恰好达到开启阈值。
        return (value < threshold && display === threshold * 100 ? '<' : '') + display + '%';
      }
      function addLayer(b, secondary) {
        if (!b || b._bruExtra || (b.source && b.source !== 'procreate')) return;
        const label = secondary ? '副笔' : dual ? '主笔' : '';
        const written = secondary ? outcome?.sub : outcome?.main;
        let unavailable = '';
        if (secondary) {
          if (dualRoute === 'main') unavailable = '未写入（仅保留主笔）';
          else if (dualRoute === 'bake') unavailable = '未独立写入（静态合成不保留副笔动态）';
          else if (dualRoute !== 'compact' && dualRoute !== 'pair') unavailable = '待确认（取决于副笔导出方式）';
        }
        if (b.wetEdgesOn) {
          let status = unavailable;
          if (!status) {
            if (written?.wetEdgesOn === true) {
              status = '参数映射（已写入湿边开关，实际笔触待验证）';
            } else if (Number(b.wetEdgesAmount || 0) < 0.6) {
              status = '未开启（湿边强度低于 60%，避免描边过黑；密集颗粒可能降低墨量近似湿边）';
            } else if (!secondary && !written && opts?.pressure !== false && dual &&
                (dualRoute === 'pair' || dualRoute === 'compact') && hsjModel.isWetOverlayGlaze(b)) {
              status = '近似（双层强湿边按导出路径保留，实际笔触待验证）';
            } else if (!secondary && b.scatterOn && b.scatterPct >= 10) {
              status = '未开启（散布不低于 10%，避免描边过黑；单笔可能降低墨量近似湿边）';
            } else if (written?.wetEdgesOn === false) {
              status = '未开启（此层未启用湿边）';
            } else if (dual) {
              // 拆对会调整副笔散布和颗粒层，不能用原始图层推断已经写入。
              status = '近似（按层转换，散布或独立颗粒层可能关闭湿边）';
            } else {
              const match = bruIndependentTexture(b, bruReportOptions(opts || {}));
              const keepWet = match?.dense === 'fine' && b.grainBlendMode === 19;
              status = match?.grainLayer && !keepWet ? '未开启（独立颗粒层避免黑边）'
                : '参数映射（启用湿边，实际笔触待验证）';
            }
          }
          result.push([label + '湿边', 'wetEdgesOn', null, { source:percent(b.wetEdgesAmount, 0.6), status }]);
        }
        if (b.smudgeOn || b.dynamicsMix > 0) {
          const active = written?.smudgeOn ?? deps.bruMixSettings(b).on;
          const status = unavailable || (active
            ? (written?.smudgeOn === true ? '近似（已写入画世界混色开关，实际笔触待验证）' : '近似（按画世界混色转换，实际笔触待验证）')
            : '未开启（保留普通绘图出墨）');
          const source = percent(b.smudgeOn ? b.smudgeAmount : b.dynamicsMix, 0.5);
          result.push([label + '混色/涂抹', 'smudgeOn', null, { source, status }]);
        }
      }
      addLayer(brush, false);
      if (dual) addLayer(brush.dualSubBrush, true);
      return result;
    }

    function buildCompareHtml(brushList, target, meta) {
      const targetLabel = target === 'udongman' ? '优动漫 / CSP（ABR兼容）' : target === 'udongman_sut' ? '优动漫 / CSP 原生 .sut（实验）' : target === 'udongman_mtd' ? '优动漫 / .mtd 绘画助手包（实验）' : target;
      const rawCache = new WeakMap();
      const requestedTarget = target;
      target = reportTarget(target);
      const selection = (meta && meta.selection) || brushList;
      const options = meta && meta.options;
      const keptPipes = keptGihPipes(selection, target, options, rawCache);
      if (isSutTarget(target)) brushList.forEach(function (b) {
        const list = sutSelection(b, selection, options);
        const raw = !!rawSutGroup(b, list, options);
        rawCache.set(b, raw || (sutPatchGroup(b, list, options || {}) ? 'patch' : false));
      });
      const NL = String.fromCharCode(10);
      const fields = [
        ['尺寸', 'sizePx', function (v) { return reportNumber(v, 1, 'px'); }],
        ['间距', 'spacingPct', formatSpacingPercent],
        ['角度', 'angle', function (v) { return reportNumber(v, 1, '°'); }],
        ['圆度', 'roundness', function (v) { return reportNumber(v, 1, '%'); }],
        ['水平翻转', 'flipX', function () { return '开'; }],
        ['垂直翻转', 'flipY', function () { return '开'; }],
        ['不透明度', 'opacity', function (v) { return reportNumber(v, 100, '%'); }],
        ['流量', 'flowPct', function (v) { return reportNumber(v, 100, '%'); }],
        ['硬度', 'hardness', function (v) { return Math.round(v * 100) + '%'; }],
        ['最小直径', 'minSizeRatio', function (v) { return Math.round(v * 100) + '%'; }],
        ['最小不透明度', 'minOpacityRatio', function (v) { return Math.round(v * 100) + '%'; }],
        ['大小随机', 'sizeJitterPct', function (v) { return Math.round(v) + '%'; }],
        ['角度随机', 'angleJitterDeg', function (v) { return Math.round(v) + '°'; }],
        ['散布', 'scatterPct', function (v) { return Math.round(v) + '%'; }],
        ['散布数量', 'scatterCount', function (v) { return String(Math.round(v)); }],
        ['纹理深度', 'textureDepth', function (v) { return Math.round(v * 100) + '%'; }],
        ['锥度', 'taperOn', function () { return '开'; }],
        ['湿边', 'wetEdgesOn', function () { return '开'; }],
        ['混色/涂抹', 'smudgeOn', function () { return '开'; }],
        ['橡皮模式', 'eraser', function () { return '开'; }],
        ['颜色动态', 'colorDynamicsOn', function () { return '开'; }],
        ['平滑', 'smoothingStrength', function (v) { return Math.round(v * 100) + '%'; }],
        ['毛刷笔尖', 'bristle', function (v) { return v.shapeName === 'flatPoint' ? '平点形（扁凿近似）' : (v.shapeName === 'roundDull' ? '圆钝形' : ('形状' + v.shape)); }],
        ['侵蚀/喷枪笔尖', 'dTips', function (v) { return (v.kind === 'erodible' ? '侵蚀·' : '喷枪·') + (v.shapeName || v.shape); }],
        ['双笔刷', 'dualOn', function () { return '开'; }],
        ['锥度起笔长度', 'taperStartLength', function (v) { return String(Math.round(v * 100) / 100); }],
        ['锥度收笔长度', 'taperEndLength', function (v) { return String(Math.round(v * 100) / 100); }]
      ];
      const support = {
        sut: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','纹理深度','最小直径','最小不透明度','压感尺寸','压感不透明度','锥度','湿边','颜色动态','平滑','锥度起笔长度','锥度收笔长度','散布数量','散布','双笔刷'],
        mtd: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','纹理深度','最小直径','最小不透明度','压感尺寸','压感不透明度','锥度','湿边','颜色动态','平滑','锥度起笔长度','锥度收笔长度','散布数量','散布','双笔刷'],
        abr: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理深度','锥度','湿边','混色/涂抹','颜色动态','平滑','双笔刷'],
        bru: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理深度','锥度','湿边','混色/涂抹','颜色动态','平滑','双笔刷'],
        brushset: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理深度','锥度','湿边','混色/涂抹','颜色动态','平滑'],
        brush: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理深度','锥度','湿边','混色/涂抹','颜色动态','平滑'],
        kbundle: ['橡皮模式','尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','散布','纹理深度','混色/涂抹','颜色动态'],
        gbr: ['尺寸','间距'], gih: ['尺寸','间距'],
        gdyn: ['压感尺寸','压感不透明度'], bs: ['圆度','角度','不透明度','压感尺寸','压感不透明度'],
        prbr: ['尺寸','间距','角度','不透明度','硬度','流量','压感尺寸','最小直径','散布','湿边','混色/涂抹'],
        myb: ['橡皮模式','尺寸','间距','角度','圆度','不透明度','硬度','最小直径','最小不透明度','大小随机','散布','混色/涂抹','颜色动态'],
        painter: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','大小随机','散布'], sai2: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','数量随机','圆度随机','湿边','混色/涂抹','颜色动态','前背景色随机','色相随机','饱和度随机','亮度随机','平滑','纹理深度'], png: ['尺寸','间距','角度','圆度','不透明度'],
        medibang: ['尺寸','不透明度','最小直径','压感尺寸','压感不透明度'], mbini: ['尺寸','不透明度','最小直径','压感尺寸','压感不透明度'],
        gobrush: ['尺寸','间距','水平翻转','垂直翻转','不透明度','最小直径','最小不透明度','流量','散布','大小随机','纹理深度','压感尺寸','压感不透明度','锥度','锥度起笔长度','锥度收笔长度','平滑','湿边','颜色动态','双笔刷'],
        gopaint_set: ['尺寸','间距','不透明度','散布','大小随机','纹理深度','压感尺寸','压感不透明度','锥度','锥度起笔长度','锥度收笔长度','平滑','湿边','颜色动态','双笔刷'], gopaint_abr: ['尺寸','间距','不透明度','纹理深度']
      };
      const keep = support[target] || [];
      const esc = function (x) { return String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); };
      const b64 = function (bytes) {
        if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
        let s2 = '';
        for (let i = 0; i < bytes.length; i += 8192) s2 += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        return btoa(s2);
      };
      const thumb = function (brush) {
        if (!brush) return '';
        let tp = brush.tip;
        try {
          if (!tp || (!tp.rgba && !tp.data)) tp = synthTip(brush);
          if (!tp || !(tp.w > 0 && tp.h > 0)) return '';
          let w = tp.w, h = tp.h, rgba = tp.rgba;
          const scale = Math.min(1, 96 / Math.max(w, h));
          const nw = Math.max(1, Math.round(w * scale)), nh = Math.max(1, Math.round(h * scale));
          // This is a material thumbnail, not a preview stroke. Keep the
          // original pixel frame and decode sampled ABR coverage before
          // falling back to a synthetic mask for genuinely procedural tips.
          if (!rgba) {
            if (!tp.data || tp.data.length < w * h * (tp.bpp || 1)) return '';
            const gray = util.tipGray8(tp);
            const mask = scale < 1 ? util.resizeMaskArea(gray, w, h, nw, nh) : gray;
            rgba = new Uint8Array(nw * nh * 4);
            for (let i = 0; i < nw * nh; i++) rgba[4 * i + 3] = mask[i];
          } else if (scale < 1) {
            rgba = png.resize(rgba, w, h, nw, nh);
          }
          w = nw; h = nh;
          // 预览像素拷贝：把单色白笔尖转为深色前景，避免白底上纯白圆头不可见
          const outRgba = new Uint8Array(rgba.length);
          let hasColor = false;
          for (let i = 0; i < rgba.length; i += 4) {
            if (rgba[i + 3] > 8 && (Math.abs(rgba[i] - rgba[i + 1]) > 14 || Math.abs(rgba[i] - rgba[i + 2]) > 14)) {
              hasColor = true; break;
            }
          }
          const tex = brush.hasTexture && typeof textureGray === 'function' ? textureGray(brush) : null;
          const depth = tex ? Math.max(0.25, Math.min(1, Number.isFinite(Number(brush.textureDepth)) ? Number(brush.textureDepth) : 0.7)) : 0;
          for (let y = 0; y < h; y++) {
            const ty = tex ? Math.min(tex.h - 1, Math.floor(y * tex.h / h)) : 0;
            for (let x = 0; x < w; x++) {
              const i = (y * w + x) * 4;
              let a = rgba[i + 3];
              if (tex && a > 0) {
                const tx = Math.min(tex.w - 1, Math.floor(x * tex.w / w));
                const g = tex.gray[ty * tex.w + tx] / 255;
                // 用纹理灰度调制不透明度（兼容黑图白底和白图黑底，让平铺图案清晰可见）
                const mod = 1 - depth + depth * (1 - g);
                a = Math.max(0, Math.min(255, Math.round(a * mod)));
              }
              if (hasColor) {
                outRgba[i] = rgba[i]; outRgba[i + 1] = rgba[i + 1]; outRgba[i + 2] = rgba[i + 2]; outRgba[i + 3] = a;
              } else {
                outRgba[i] = 24; outRgba[i + 1] = 24; outRgba[i + 2] = 24; outRgba[i + 3] = a;
              }
            }
          }
          const p = png.encode(w, h, outRgba);
          return '<img alt="tip" src="data:image/png;base64,' + b64(p) + '">';
        } catch (e) { return ''; }
      };
      const out = [];
      out.push('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">');
      out.push('<title>参数对比 · ' + esc(targetLabel) + '</title>');
      out.push('<style>');
      out.push('body{font:14px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:24px;color:#222;background:#fafafa}');
      out.push('h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:24px 0 8px}');
      out.push('.meta{color:#666;margin-bottom:16px}');
      out.push('.card{background:#fff;border:1px solid #e5e5e5;border-radius:10px;padding:16px;margin-bottom:16px;display:flex;gap:16px;flex-wrap:wrap}');
      out.push('.tip{width:120px;text-align:center;color:#888}.tip img{max-width:96px;max-height:96px;background:repeating-conic-gradient(#eee 0% 25%,#fff 0% 50%) 50%/12px 12px;border:1px solid #e5e7eb;border-radius:6px}');
      out.push('table{border-collapse:collapse;flex:1;min-width:320px}');
      out.push('th,td{border:1px solid #eee;padding:5px 8px;text-align:left;font-size:13px}');
      out.push('th{background:#f7f7f7;font-weight:600}');
      out.push('.ok{color:#2a7a2a;font-weight:600}.warn{color:#b45309;font-weight:600}.no{color:#b03030;font-weight:600}.off{color:#777}');
      out.push('</style></head><body>');
      out.push('<h1>参数对比</h1>');
      const totalSelected = selection && selection.length > brushList.length ? selection.length : brushList.length;
      const countLabel = totalSelected > brushList.length ? (totalSelected + '（当前预览前 ' + brushList.length + ' 支）') : String(brushList.length);
      out.push('<div class="meta">目标格式：<b>' + esc(targetLabel) + '</b> · 笔刷数：' + countLabel + (meta && meta.fileName ? ' · 来源：' + esc(meta.fileName) : '') + '</div>');
      out.push('<div class="meta">状态按当前写出路径判断；参数映射不等于笔触一致，目标软件效果仍需验证。</div>');
      out.push('<div class="meta">双笔刷：ABR / Procreate 写出原生结构，画世界默认每支源笔刷输出一条；不能安全内嵌副笔时，按静态合成或仅主笔输出。可另选「主笔+辅助条目」。</div>');
      if (target === 'sai2' && options?.sai2Native) out.push('<div class="meta">原生工具组为实验功能，请按包内说明在设置副本中登记并验证。</div>');
      else if (MANUAL_ADVICE[target]) out.push('<div class="meta">手动补全建议：' + esc(MANUAL_ADVICE[target]) + '</div>');
      brushList.forEach(function (b, idx) {
        out.push('<div class="card">');
        out.push('<div class="tip">' + thumb(b) + '<div>' + esc(b.name || ('笔刷 ' + (idx + 1))) + '</div></div>');
        out.push('<table><tr><th>参数</th><th>原值</th><th>状态</th></tr>');
        const sprayGroup = gimpGroupReport(b, requestedTarget, options);
        const outcomes = meta && meta.goPaintOutcomes;
        const goPaintDual = target === 'gobrush' ?
          goPaintActual(b, requestedTarget, outcomes) || goPaintDualPreview(b, requestedTarget, options, rawCache) : null;
        const fallback = bruReportFallback(b, target, options, meta && meta.bruOutcomes);
        const dualRoute = fallback ? fallback.route : bruDualRoute(b, target, meta && meta.options);
        if (dualRoute === 'failed') {
          out.push('<tr><td>笔刷</td><td></td><td class="no">' + esc(bruCompactFallbackStatus(fallback)) + '</td></tr></table></div>');
          return;
        }
        for (const f of reportFields(fields, target, b, options, dualRoute, meta?.bruInkOutcomes?.get(b))) {
          const v = reportValue(b, f);
          if (!reportFieldPresent(v, f[1], target)) continue;
          let text = f[2] ? f[2](v) : String(v);
          if (f[0] === '双笔刷') text = dualDesc(b);
          if (f[1] === 'dualOn' && target === 'all') {
            const routes = [['gopaint', '天生会画双笔刷（逐支）'], ['gopaint_set', '天生会画双笔刷（成组）']];
            let shown = false;
            for (const [kind, label] of routes) {
              const info = goPaintActual(b, kind, outcomes);
              if (!info) continue;
              shown = true;
              out.push('<tr><td>' + esc(label) + '</td><td>' + esc(text) + '</td><td class="' +
                (info.route === 'native' ? 'ok' : 'no') + '">' + esc(goPaintDualStatus(info)) + '</td></tr>');
            }
            if (shown) continue;
          }
          if (f[1] === 'angleJitterDeg' && b.source === 'abr') text = Math.round(v) + '%（PS）';
          const status = f[3]?.status || conversionStatus(b, requestedTarget, f[1], keep.indexOf(f[0]) >= 0, options, rawCache, dualRoute, fallback, goPaintDual, sprayGroup);
          const ok = /^(原样|原生|参数映射)/.test(status);
          const warn = /^近似/.test(status);
          out.push('<tr><td>' + esc(f[0]) + '</td><td>' + esc(text) + '</td><td class="' + (status === '未启用' ? 'off' : ok ? 'ok' : warn ? 'warn' : 'no') + '">' + esc(status) + '</td></tr>');
        }
        for (const [label, text, approximate] of [...ipvReportRisks(b, target), ...cspReportRisks(b, target, selection, options, rawCache), ...sourceRisks(b, target, options, keptPipes)]) {
          out.push('<tr><td>' + esc(label) + '</td><td colspan="2" class="' +
            (approximate === true ? 'warn' : 'no') + '">' + esc(text) + '</td></tr>');
        }
        for (const entry of canvasBlendReport(b, requestedTarget)) {
          out.push('<tr><td>画布混合</td><td colspan="2" class="no">' + esc(entry.text) + '</td></tr>');
        }
        for (const note of bruPcPressureWarnings([b], target, meta && meta.options)) {
          out.push('<tr><td>画世界压感</td><td colspan="2" class="no">' + esc(note) + '</td></tr>');
        }
        out.push('</table></div>');
      });
      out.push('</body></html>');
      return out.join(NL);
    }
  
    function dualDesc(brush) {
      const d = brush.dualBrush || {};
      const parts = [];
      if (d.name) parts.push(d.name);
      if (d.blend) parts.push(d.blend);
      if (d.diameter) parts.push(Math.round(d.diameter) + 'px');
      if (d.useScatter) parts.push('散布' + Math.round(d.scatterPct || 0) + '%×' + (d.count || 1));
      return parts.length ? parts.join(' · ') : '开';
    }
  
    const MANUAL_ADVICE = {
      abr: '纹理：先在 PS 图案面板导入配套 .pat；双笔刷：导入后核对混合模式和笔触',
      bru: '散布：画世界刻度更小，可用「散布换算系数」微调；双笔刷：默认输出画世界 3.0 原生「单支内嵌副笔尖」，高级设置可切回「主笔+辅助条目」',
      brushset: '双笔刷写入 Sub01，倾斜/速度动态分别映射；请在 Procreate 验证笔触',
      brush: '双笔刷写入 Sub01，倾斜/速度动态分别映射；请在 Procreate 验证笔触',
      kbundle: '请在 Krita「画笔设置」里核对不透明度和流量曲线。双笔刷请按逐笔报告核对蒙版或静态合成效果',
      gbr: '如有 .gtp 请选用同名工具预设。仅导出位图时请核对画笔设置',
      gih: '如有 .gtp 请选用同名工具预设。仅导出管道时请核对显示尺寸',
      prbr: '可选原生组 .przp。若未识别笔尖，可逐支导出并在 Head 页导入备用 .head.png',
      gdyn: '独立 GIMP 动态文件。重建仅输出压感和方向开关，另选笔尖后生效。',
      bs: '生成全新 Lua 椭圆脚本，纹理近似为 8×8 灰阶点阵。原脚本逻辑和双笔不保留。',
      myb: '当前仅输出参数化圆形/椭圆笔尖，不写入自定义采样笔尖、双笔或纹理图；速度与倾斜按可用传感器近似转换，请核对实际笔触',
      painter: '笔尖/半径：Painter 里按 PNG/nib 手动微调；双笔刷：已合成近似',
      sai2: '输出可直接拖进 文档\\SYSTEMAX Software Development 的 SAIv2/settings 目录；包内 SAI2参数记录.txt 是兼容参数文本，不是新版.saitdat原生预设。工具尺寸/浓度/压感与配套纹理需在SAI2中设置',
      png: '仅笔尖图 + 参数文本，需在目标软件里手动建笔刷',
      medibang: '位图笔刷导入后可在 MediBang 里调间距/压感',
      mbini: '在备份中合并 Brush2.ini 后重启，普通位图请核对绘图间隔',
      gobrush: '压力曲线按模板写入，可在天生会画里手动调曲线',
      gopaint_set: '压力曲线按模板写入，可在天生会画里手动调曲线',
      gopaint_abr: '文本参数有限，需在目标软件里补全'
    };
  
    /* 转出前审计：哪些笔刷**源文件没有 shape（笔尖/形状）图片**。
       这类笔刷转出时只能按参数生成圆形/椭圆笔尖（computed），或只有纹理图（grain）。
       用户要求「转出时明确提示」，所以判断集中在这里，UI 只负责显示。 */
    function tipSourceAudit(brushList, opts) {
      /* 【第271轮】noTip 再拆一层，因为「缺笔尖」有兩種完全不同的成因，提示也该不同：
         · noTipRef   源里**引用了**内置笔尖图（oldTexId/ptN），但这次没取到像素 → 导入素材库能解决
         · paramOnly  源里**根本没有引用任何图**（纯参数化画出来的笔尖）→ 任何图库都补不了，
                      转出后按参数生成圆/椭圆笔尖。这种情况不该报「缺图库」，用户会以为导库没生效。 */
      const out = { noTip: [], noTipRef: [], paramOnly: [], noTipOther: [], procedural: [], grainOnly: [], bruTexOnly: [], bruTexMissing: [], procreateBundledMissing: [], procreateNoTip: 0 };
      const target = opts && opts.target;
      const textureOnly = target === 'texture_png';
      const tipOnly = target === 'png';
      const shapeLibLoading = !!(opts && opts.shapeLibLoading);
      const hsjShapesLoading = !!(opts && opts.hsjShapesLoading);
      const hsjTexLoading = !!(opts && opts.hsjTexLoading);
      for (const b of (brushList || [])) {
        if (!b || b.enabled === false) continue;
        /* 【第272轮】Procreate 的 shape/grain 常常是「引用 App 内置素材库」（bundledShapePath /
           bundledGrainPath），笔刷包里不带图。没导素材库时这些引用解析不出像素，纹理就全丢——
           这是**可修**的，必须提示去导库（以前完全静默，用户只能看到「转出来是实色」）。 */
        let procreatePending = false;
        if (b.source === 'procreate') {
          const wantShape = b.bundledShapePath && b.bundledShapePath !== '$null';
          const missingGrain = layer => layer.bundledGrainPath && layer.bundledGrainPath !== '$null' &&
            layer.textureDepth !== 0 && !layer._grainRgba?.w;
          const sub = b.dualOn && b.dualBrush?.enabled !== false && b.dualSubBrush;
          const missing = [];
          if (!textureOnly && !tipOnly && sub && sub.bundledShapePath && sub.bundledShapePath !== '$null' && !sub.tip) missing.push(sub.bundledShapePath);
          if (!tipOnly && sub && missingGrain(sub)) missing.push(sub.bundledGrainPath);
          procreatePending = wantShape && !b.tip;
          const needsMainShape = !textureOnly && procreatePending;
          const needsMainGrain = !tipOnly && missingGrain(b);
          if (!shapeLibLoading && (needsMainShape || needsMainGrain || missing.length)) {
            out.procreateBundledMissing.push(missing.length ? b.name + '（副笔缺少 ' + missing.join('、') + '）' : b.name);
          }
        }
        if (textureOnly) {
          if (b.source === 'bru' && !b.oldTexId && b.texAssetId && b.hasTexture !== false) {
            if (textureGray(b)) out.bruTexOnly.push(b.name);
            else if (!hsjTexLoading) out.bruTexMissing.push(b.name);
          }
          continue;
        }
        const hasTip = !!b.tip; // A secondary image cannot replace the missing primary.
        /* 已归到「等素材库」的 Procreate 笔刷不再重复报「没有笔尖图」：
           它们不是没有图，是图在 App 内置库里、这次没取到。两条一起提示只会互相打脸。 */
        if (procreatePending && !hasTip) continue;
        if (!hasTip) {
          /* 【第198轮】画世界官方「小方块/网点」类：文件里没有笔尖图，图案全靠内置纹理 ptN。
             这不是「缺笔尖」——单独归类，下载纹理库后应提示已补上，而不是继续报缺图。 */
          if (b.source === 'bru' && !b.oldTexId && b.texAssetId && b.hasTexture !== false) {
            if (textureGray(b)) out.bruTexOnly.push(b.name);
            else if (!tipOnly && !hsjTexLoading) out.bruTexMissing.push(b.name);
            continue;
          }
          // A native pixel preset keeps its generated tip definition. There is no missing image to synthesize.
          if (opts && opts.target === 'kbundle' && opts.fidelity !== false && !opts.forceRebuild &&
              b.source === 'krita' && b.paintop === 'paintbrush' && b._rawXml && !b._rawKritaTips?.mainName && !b._rawKritaTips?.maskOn && !b.dualOn &&
              b._rawParsedFlags && b._rawParsedFlags.nativeAutoTip === true) continue;
          out.noTip.push(b.name);
          if (builtinTipKey(b)) {
            if (!hsjShapesLoading) out.noTipRef.push(b.name);
          } else if (b.source === 'bru') out.paramOnly.push(b.name);
          else if (b.source === 'krita' && b._rawKritaTips && b._rawKritaTips.main && b._rawKritaTips.main.issue) {
            if (!out.kritaMissing) out.kritaMissing = [];
            out.kritaMissing.push(b.name);
          } else out.noTipOther.push(b.name);
          if (b.computed || b.bruProceduralTip) out.procedural.push(b.name);
          if (b.source === 'procreate') out.procreateNoTip++;
        } else if (b.tipSource === 'grain') {
          out.grainOnly.push(b.name);
        }
      }
      return out;
    }
  
    function tipSourceHint(audit) {
      /* 【第271轮】只留**需要用户动手**的提示。用户反馈（截图）：导入图库后仍看到
         「源文件没有笔尖图片…」和「已读取源文件内的纹理或从纹理库补上…」这类话，
         既没有可执行动作、又让人以为图库没生效。现在的口径：
           · 引用了内置图但没取到 → 提示导入图库（可解决）
           · 源里压根没有图（参数化笔尖）→ 不提示（补不了，说了也没用）
           · 纹理已补上 → 不提示（既成事实）
           · 只有纹理图没有形状图 → 不提示（导出照常，差异由转换报告覆盖）
         真正要保留的是「图案来自内置纹理但库里没有」——那一步会转成实心圆，必须提示。 */
      const msgs = [];
      const list = Object.assign({ noTip: [], noTipRef: [], paramOnly: [], noTipOther: [], procedural: [], grainOnly: [], bruTexOnly: [], bruTexMissing: [], procreateBundledMissing: [], procreateNoTip: 0 }, audit || {});
      function names(arr, n) {
        const head = arr.slice(0, n).join('、');
        return arr.length > n ? head + ' 等' : head;
      }
      if (list.noTipRef.length) {
        msgs.push(list.noTipRef.length + ' 支笔刷的笔尖图在素材库里没取到：' + names(list.noTipRef, 3) +
          '；到「高级设置 → 素材库」导入笔尖图库后重新导入，否则会按参数生成近似圆形笔尖');
      }
      if (list.bruTexMissing.length) {
        msgs.push(list.bruTexMissing.length + ' 支画世界内置笔刷的图案来自内置纹理，但纹理库里没找到：' + names(list.bruTexMissing, 3) +
          '；请在「高级设置 → 素材库」下载画世界纹理库后重新导入，否则只能转出实心圆笔尖');
      }
      if (list.procreateBundledMissing.length) {
        msgs.push(list.procreateBundledMissing.length + ' 支 Procreate 笔刷缺少引用的内置素材，可能影响形状或颗粒。' + names(list.procreateBundledMissing, 3) +
          '。请在「高级设置 → 素材库」导入含对应原图的 Procreate 笔尖图库，再重新导入笔刷。若仍缺图，请核对原笔刷引用。');
      }
      /* 画世界的参数化笔尖（源里没有图、也没有引用）只归类不提示：补不了，说了也没用。
         其它来源（abr/prbr…）真的没有笔尖图属于异常，仍要提一句「会按参数生成」。 */
      if (list.kritaMissing && list.kritaMissing.length) {
        msgs.push(list.kritaMissing.length + ' 支 Krita 笔刷缺主笔尖：' + names(list.kritaMissing, 3) +
          '；原格式保留引用，转其他格式时可能生成近似笔尖。请补齐源包素材。');
      }
      if (list.noTipOther.length) {
        msgs.push(list.noTipOther.length + ' 支笔刷没有笔尖图：' + names(list.noTipOther, 3) + '；会按参数生成近似笔尖');
      }
      return msgs;
    }
  
    /* 【第302轮（作者：Claude）R302-04】Procreate「Apple Pencil → 压力」自定义曲线的报告口径。
       brushset/brush：原样或写回；Krita / MyPaint：尺寸、不透明度两条按曲线形状近似；其它目标与其余曲线：丢失。 */
    const PRESSURE_CURVE_LABELS = {
      dynamicsPressureSizeCurve: '尺寸', dynamicsPressureOpacityCurve: '不透明度', dynamicsPressureHueCurve: '色相',
      dynamicsPressureSaturationCurve: '饱和度', dynamicsPressureBrightnessCurve: '亮度', dynamicsPressureSecondaryColorCurve: '副色',
      dynamicsPressureBleedCurve: '渗色', dynamicsPressureShapeRoundnessCurve: '圆度', dynamicsPressureTransferModulationCurve: '流量调制',
      dynamicsPressurePlotJitterCurve: '散布', dynamicsPressurePlotJitterLongitudinalCurve: '纵向散布', dynamicsPressurePlotSpacingJitter: '间距抖动',
      dynamicsPressureStampCountCurve: '数量', dynamicsPressureStampCountJitterCurve: '数量抖动', dynamicsPressureShapeScatterCurve: '旋转散布',
      dynamicsPressureSizeJitterCurve: '尺寸抖动', dynamicsPressureOpacityJitterCurve: '不透明度抖动', dynamicsPressureHueJitterCurve: '色相抖动',
      dynamicsPressureShapeRoundessVerticalJitterCurve: '圆度纵向抖动', dynamicsPressureGrainDepthCurve: '纹理深度',
      dynamicsPressureGrainDepthJitterCurve: '纹理深度抖动', dynamicsPressureGrainMovementCurve: '纹理移动', dynamicsPressureGrainScaleCurve: '纹理缩放',
      dynamicsPressureGrainZoomCurve: '纹理缩放(zoom)', dynamicsPressureSmudgePullCurve: '涂抹拉力', dynamicsPressureWetPullCurve: '湿混拉力',
      dynamicsPressureCharge: '湿混载色', dynamicsPressureDilutionCurve: '湿混稀释', dynamicsPressureAttackCurve: '湿混起笔',
      dynamicsPressureGradeCurve: '湿混层次', dynamicsPressureBlurCurve: '湿混模糊'
    };
    /* 【第385轮（作者：Lead，第399轮事故后重新落地）】Procreate 副笔混合在画世界 13 个混合模式里
       没有对应项的有 9 个（screen/add/exclusion/hardLight/color/luminosity/hue/saturation/softLight）。
       写出的值仍是 normal（保持既有行为不变），但报告必须说清楚，不能静默降级。
       只做「如实告知」，不写近似映射：近似值没有实画依据。 */
    const DUAL_BLEND_ZH = {
      screen: '滤色', add: '线性减淡（添加）', exclusion: '排除', hardLight: '强光',
      color: '颜色', luminosity: '明度', hue: '色相', saturation: '饱和度', softLight: '柔光'
    };
    /* 【第443轮（作者：Lead）】副混合损失报告改正：改前说「画世界无对应模式，已按正常写入」，
       但写侧并不写「正常」—— 双笔被**烘焙进主笔笔尖**，按 `PROCREATE_BAKED_DUAL_MODES` 的族合成。
       改前那张表只有 3 条，其余码落到 BRU 编号数组上（difference→screen、subtract→multiply…），
       报告文案与实际行为两头都对不上。现在：能精确表达的说「按 X 合成」，只能近似的说「近似为 X」。 */
    const BAKED_FAMILY_ZH = {
      nrml: '正常（并集）', mltp: '正片叠底', drkn: '变暗', scrn: '滤色', add: '线性减淡（加法）',
      lghn: '变亮', ovrl: '叠加', sub: '减去', diff: '差值', excl: '排除'
    };
    const BAKED_FAMILY_APPROX_ZH = {
      div: '滤色', cdiv: '滤色', hrdl: '叠加', sftl: '叠加',
      nrml_only_color: '正常（颜色/明度在单 alpha 通道无对应）'
    };
    function dualBlendReport(b, target, dualRoute) {
      if (!b || target !== 'bru') return [];
      if (b.source !== 'procreate' || !b.dualOn) return [];
      const name = bru.dualBlendUnmappedName ? bru.dualBlendUnmappedName(b.procreateDualBlendMode) : null;
      if (!name) return [];
      const code = Number(b.procreateDualBlendMode);
      if (dualRoute === 'main') return [];
      const label = '副笔混合「' + (DUAL_BLEND_ZH[name] || name) + '」（Procreate ' + code + '）';
      if (dualRoute === 'pair' || dualRoute === 'compact') {
        return [{ kept: false, text: label + '：原生双笔仅近似映射，请在画世界核对' }];
      }
      const fam = dualBlendCode(code, 'procreate') || 'mltp';
      const approx = BAKED_FAMILY_APPROX_ZH[fam];
      if (approx) {
        return [{
          kept: false,
          text: label + '：画世界无该模式，烘焙时近似为「' + approx + '」'
        }];
      }
      return [{
        kept: false,
        text: label + '：画世界无该模式，已按「' + (BAKED_FAMILY_ZH[fam] || fam) + '」合成进主笔笔尖'
      }];
    }
    // Compare the canonical canvas mode against the same tables as the writers.
    function canvasBlendReport(b, target) {
      if (!b) return [];
      const dest = reportTarget(target), table = ir.CANVAS_BLEND;
      const mode = table.fromBrush(b);
      if (!mode || mode === 'normal') return [];
      let label;
      if (dest === 'bru' && b.source !== 'bru' && table.toBru(mode) === undefined) label = '画世界';
      if (dest === 'abr' && b.source !== 'abr' && table.toPhotoshop(mode) === 'Nrml') label = 'Adobe';
      if (dest === 'ibispaint' && b.source !== 'ibispaint' && table.toIbis(mode) === 0) label = '爱笔思画';
      if (!label) return [];
      const code = table.toProcreate(mode);
      const name = hsjModel.canvasLabel(code) || mode;
      const from = b.source === 'procreate' ? '（Procreate ' + code + '）' : '';
      return [{kept:false, text:'画布混合「' + name + '」' + from + '：' + label + '无对应模式，已按「正常」写出'}];
    }
    function pressureCurveReport(b, target) {
      const curves = b && b.procreatePressureCurves;
      if (!curves || typeof curves !== 'object') return [];
      return Object.keys(curves).sort().map(function (key) {
        const label = '压感曲线·' + (PRESSURE_CURVE_LABELS[key] || key);
        const sizeOrOpacity = key === 'dynamicsPressureSizeCurve' || key === 'dynamicsPressureOpacityCurve';
        if (target === 'brushset' || target === 'brush') return { kept: true, text: label + '：原生结构' };
        if (key === 'dynamicsPressureOverall' && target === 'bru') return { kept: true, text: label + '：参数映射（画世界全局压力曲线）' };
        if (key === 'dynamicsPressureOverall' && ['gopaint', 'gobrush', 'gopaint_set'].includes(target)) return { kept: true, text: label + '：参数映射（天生会画全局压感曲线）' };
        if (key === 'dynamicsPressureOverall' && (target === 'kbundle' || target === 'kpp' || target === 'myb' || isSutTarget(target))) {
          return { kept: false, approximate: true, text: label + '：近似（按开启压感的尺寸/不透明度通道分别写入）' };
        }
        if (sizeOrOpacity && target === 'kbundle') return { kept: false, text: label + '：近似（Krita 传感器曲线，只换形状）' };
        if (sizeOrOpacity && target === 'myb') return { kept: false, approximate: true, text: label + '：近似（MyPaint 压力输入折线）' };
        return { kept: false, text: label + '：丢失（目标格式没有对应曲线）' };
      });
    }
  
    // 传递里的流量控制、流量抖动与不透明度抖动是三个独立参数。
    // 画世界可写 f27（流量抖动）与 f15（不透明度随机）；Procreate 可写 dynamicsJitterOpacity，不能一概算丢。
    function abrTransferWarnings(list, target, opts) {
      const pc = target === 'brush' || target === 'brushset';
      const toKrita = target === 'kpp' || target === 'kbundle';
      if (!pc && !toKrita && target !== 'bru') return [];
      const off = opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off'));
      const lost = new Set();
      let mapped = 0, projected = 0;
      for (const b of list) {
        if (b.source !== 'abr') continue;
        if (b.dynamicsControlFlow === 2 && !off && b.pressureFlow !== false) {
          if ((pc && procreate.foreignFlowPressure(b, opts) !== undefined) ||
              (target === 'bru' && hsjModel.abrFlowFloor(b, opts) !== undefined) ||
              (toKrita && krita.abrFlowFloor(b) !== undefined)) mapped++;
          else lost.add('独立流量压感');
        }
        else if (b.dynamicsControlFlow > 0 && b.dynamicsControlFlow !== 2) lost.add('独立流量控制');
        if (pc && procreate.abrJitterProjection(b, opts) !== undefined) projected++;
        else if (target !== 'bru' && b.flowJitterPct > 0) lost.add('流量抖动');
        if (!pc && target !== 'bru' && b.opacityJitterPct > 0) lost.add('不透明度抖动');
      }
      const label = pc ? 'Procreate' : toKrita ? 'Krita' : '画世界';
      const warnings = lost.size ? ['Photoshop 传递 → ' + label + '：' + [...lost].join('、') +
        '未单独映射。请保留原 ABR，导入后检查轻重笔的出墨。'] : [];
      if (projected) warnings.push('Photoshop 传递 → Procreate 有 ' + projected +
        ' 支按流量抖动设置不透明度抖动，两项不能分别保留。请保留原 ABR。');
      if (mapped) warnings.push('Photoshop 传递 → ' + label + '：' + mapped +
        ' 支独立流量压感按最小流量近似写入，压力响应和叠色效果可能变化。');
      return warnings;
    }

    function cspPcFlowWarnings(list, opts) {
      if (opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off'))) return [];
      let mapped = 0, lost = 0;
      for (const b of list) {
        if ((b.source !== 'csp' && b.source !== 'mtd') || !b._cspStroke?.flowEffector || b.pressureFlow === false) continue;
        if (procreate.foreignFlowPressure(b, opts) !== undefined) mapped++;
        else lost++;
      }
      const notes = [];
      if (mapped) notes.push('CSP → Procreate 有 ' + mapped + ' 支的独立流量压感已近似为单个强度值，请核对轻重笔的出墨。');
      if (lost) notes.push('CSP → Procreate 有 ' + lost + ' 支无法用单个强度值还原独立流量压感，已保留静态流量。');
      return notes;
    }

    // Flow sensors in a Pixel preset are separate from Opacity. A BRU
    // influence scalar, when emitted, only approximates the pressure curve.
    function kritaFlowWarnings(list, target, opts) {
      const pc = target === 'brush' || target === 'brushset';
      if (!pc && target !== 'bru') return [];
      const off = opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off'));
      let other = 0, approx = 0, lost = 0, projected = 0, dormant = 0, full = 0;
      for (const b of list) {
        if (b.source === 'krita' && (b._mappedBuildUpFlow || krita.dormantPixelFlow(b, opts))) full++;
        const flow = b.source === 'krita' && b._rawParsedFlags && b._rawParsedFlags.pixelFlow;
        if (!flow) continue;
        if (flow.other) other++;
        if (off || !b.pressureFlow) continue;
        if (!flow.wash) dormant++;
        else if (!pc && hsjModel.projectedFlowFloor(b, opts) !== undefined) projected++;
        else if ((pc ? procreate.foreignFlowPressure(b, opts) : flowCurveInfluence(b, opts)) !== undefined) approx++;
        else lost++;
      }
      const notes = [], count = n => list.length > 1 ? n + ' 支' : '';
      if (other) notes.push(count(other) + '未转换流量的非笔压传感器');
      if (full) notes.push(count(full) + '静态流量在源模式中不生效，已按满流量导出');
      if (dormant) notes.push(count(dormant) + '保存了独立流量压感，但未启用像素画笔的冲淡模式，未激活这条曲线');
      if (projected) notes.push(count(projected) + '独立流量压感已近似为流量压力下限');
      if (approx) notes.push(count(approx) + (pc ? '独立流量压感已近似为单个强度值，无法保留完整曲线'
        : '流量压感曲线仅近似为压力影响值'));
      if (lost) notes.push(count(lost) + (pc ? '独立流量压感未映射，也未合并到不透明度' : '流量压感曲线未单独映射'));
      return notes.length ? ['Krita → ' + (pc ? 'Procreate' : '画世界') + '：' +
        notes.join('；') + '。请保留原预设，导入后检查轻重笔的出墨。'] : [];
    }

    // Only fresh, ordinary BRU primary brushes. Native archive/carry and dual
    // routes need their own validation. A round-trip backup is not an engine control.
    function freshBruForPc(b) {
      return b.source === 'bru' && b._rawMeta && !b._pcScalar && !b._rawArchive && !b._nativeArchiveBackup &&
        !b._nativeArchiveRestore && !b._procreateDualBridge && !b._procreateDualBridgeInvalid &&
        b.dynamicsGlazedFlow === undefined;
    }

    function plainBruForPc(b) {
      return freshBruForPc(b) && !b.dualOn && !b.dualSubBrush && !b.bruDualRefUuid;
    }

    // The explicit all-pressure option replaces the real BRU size gain in the
    // dual primary.  Test the same brush under auto to distinguish a preserved
    // native gain from unknown, saturated, legacy, or already overridden data.
    function bruPcForcedDualSize(b, opts) {
      const forced = opts?.pressure === true || (opts?.pressure === undefined && opts?.pressureMode === 'on');
      return forced && freshBruForPc(b) && b.dualOn === true && b.bruDualRefUuid &&
        b.dualSubBrush?.source === 'bru' && b.dualBrush?.enabled !== false &&
        procreate.bruPencilSizeGain(b, {...opts, pressure:undefined, pressureMode:'auto'}) !== undefined;
    }

    function bruPcPressureWarnings(list, target, opts) {
      if ((target !== 'brush' && target !== 'brushset') ||
          (opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off')))) return [];
      const fields = new Set(), warnings = [];
      const mapped = list.filter(b => b.source === 'bru' && procreate.foreignFlowPressure(b, opts) > 0).length;
      if (mapped) warnings.push('画世界 → Procreate：' + mapped + ' 支的流量压力下限与流量压力影响已合并为近似强度，未分别保留。');
      if (list.some(b => bruPcForcedDualSize(b, opts))) {
        warnings.push('画世界 → Procreate：双笔主笔的大小压感影响在「全部开启」时改为 100%，未保留原强度。若要保留源强度，请改回「自动」。');
      }
      for (const b of list) {
        if (!plainBruForPc(b)) continue;
        if (pressureSizeOn(b) && b.minSizeRatio < 1 && b.bruPressureSizeInfluence < 100 &&
            procreate.bruPencilSizeGain(b, opts || {}) === undefined) fields.add('大小压力影响');
        if (b.pressureOpacity && b.pressureFlow !== false && b.dynamicsControlFlow !== 0 &&
            b.minFlowRatio < 1 && procreate.foreignFlowPressure(b, opts) === undefined) {
          fields.add('流量压力下限');
          if (b.bruPressureFlowInfluence < 100) fields.add('流量压力影响');
        }
      }
      if (fields.size) warnings.push('画世界 → Procreate：' + [...fields].join(' / ') +
        '未作为独立压感参数保留，轻重笔效果可能变化。请保留原 BRU，导入后试画轻重笔。');
      return warnings;
    }

    function brushLossReport(brushList, targets, opts, summary) {
      const NL = String.fromCharCode(10);
      if (!Array.isArray(targets)) targets = [targets]; // 防呆：传字符串时按字符迭代会生成逐字符假报告
      const fields = [
        ['尺寸', 'sizePx', function (v) { return reportNumber(v, 1, 'px'); }],
        ['间距', 'spacingPct', formatSpacingPercent],
        ['角度', 'angle', function (v) { return reportNumber(v, 1, '°'); }],
        ['圆度', 'roundness', function (v) { return reportNumber(v, 1, '%'); }],
        ['水平翻转', 'flipX', function () { return '开'; }],
        ['垂直翻转', 'flipY', function () { return '开'; }],
        ['不透明度', 'opacity', function (v) { return reportNumber(v, 100, '%'); }],
        ['流量', 'flowPct', function (v) { return reportNumber(v, 100, '%'); }],
        ['硬度', 'hardness', function (v) { return Math.round(v * 100) + '%'; }],
        ['最小直径', 'minSizeRatio', function (v) { return Math.round(v * 100) + '%'; }],
        ['最小不透明度', 'minOpacityRatio', function (v) { return Math.round(v * 100) + '%'; }],
        ['大小随机', 'sizeJitterPct', function (v) { return Math.round(v) + '%'; }],
        ['角度随机', 'angleJitterDeg', function (v) { return Math.round(v) + '°'; }],
        ['散布', 'scatterPct', function (v) { return Math.round(v) + '%'; }],
        ['散布数量', 'scatterCount', function (v) { return String(Math.round(v)); }],
        ['纹理', 'textureDepth', function (v) { return '深度' + Math.round(v * 100) + '%'; }],
        ['压感尺寸', 'pressureSize', function () { return '开'; }],
        ['压感不透明度', 'pressureOpacity', function () { return '开'; }],
        ['锥度', 'taperOn', function () { return '开'; }],
        ['湿边', 'wetEdgesOn', function () { return '开'; }],
        ['混色/涂抹', 'smudgeOn', function () { return '开'; }],
        ['橡皮模式', 'eraser', function () { return '开'; }],
        ['颜色动态', 'colorDynamicsOn', function () { return '开'; }],
        ['平滑', 'smoothingStrength', function (v) { return Math.round(v * 100) + '%'; }],
        ['毛刷笔尖', 'bristle', function (v) { return v.shapeName === 'flatPoint' ? '平点形（扁凿近似）' : (v.shapeName === 'roundDull' ? '圆钝形' : ('形状' + v.shape)); }],
        ['侵蚀/喷枪笔尖', 'dTips', function (v) { return (v.kind === 'erodible' ? '侵蚀·' : '喷枪·') + (v.shapeName || v.shape); }],
        ['双笔刷', 'dualOn', function () { return '开'; }],
        ['锥度起笔长度', 'taperStartLength', function (v) { return String(Math.round(v * 100) / 100); }],
        ['锥度收笔长度', 'taperEndLength', function (v) { return String(Math.round(v * 100) / 100); }]
      ];
      const support = {
        sut: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','纹理','最小直径','最小不透明度','压感尺寸','压感不透明度','锥度','湿边','颜色动态','平滑','锥度起笔长度','锥度收笔长度','散布数量','散布','双笔刷'],
        mtd: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','纹理','最小直径','最小不透明度','压感尺寸','压感不透明度','锥度','湿边','颜色动态','平滑','锥度起笔长度','锥度收笔长度','散布数量','散布','双笔刷'],
        abr: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理','压感尺寸','压感不透明度','湿边','平滑','双笔刷'],
        bru: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理','压感尺寸','压感不透明度','锥度','湿边','混色/涂抹','颜色动态','平滑'],
        brushset: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理','压感尺寸','压感不透明度','锥度','湿边','混色/涂抹','颜色动态','平滑'],
        brush: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','大小随机','角度随机','散布','散布数量','纹理','压感尺寸','压感不透明度','锥度','湿边','混色/涂抹','颜色动态','平滑'],
        kbundle: ['橡皮模式','尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','散布','纹理','压感尺寸','压感不透明度','混色/涂抹','颜色动态'],
        gbr: ['尺寸','间距'], gih: ['尺寸','间距'],
        gdyn: ['压感尺寸','压感不透明度'], bs: ['圆度','角度','不透明度','压感尺寸','压感不透明度'],
        prbr: ['尺寸','间距','角度','不透明度','硬度','流量','压感尺寸','最小直径','散布','湿边','混色/涂抹'],
        myb: ['橡皮模式','尺寸','间距','角度','圆度','不透明度','硬度','最小直径','最小不透明度','大小随机','散布','压感尺寸','压感不透明度','混色/涂抹','颜色动态'],
        ibispaint: ['尺寸','间距','角度','不透明度','流量','最小直径','最小不透明度','大小随机','角度随机','散布','压感尺寸','压感不透明度','锥度','湿边','混色/涂抹'],
        painter: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','大小随机','散布'], sai2: ['尺寸','间距','角度','圆度','不透明度','流量','硬度','最小直径','最小不透明度','压感尺寸','压感不透明度','大小随机','角度随机','散布','散布数量','数量随机','圆度随机','湿边','混色/涂抹','颜色动态','前背景色随机','色相随机','饱和度随机','亮度随机','平滑','纹理深度'], png: ['尺寸','间距','角度','圆度','不透明度'],
        medibang: ['尺寸','不透明度','最小直径','压感尺寸','压感不透明度'], mbini: ['尺寸','不透明度','最小直径','压感尺寸','压感不透明度'],
        gobrush: ['尺寸','间距','水平翻转','垂直翻转','不透明度','最小直径','最小不透明度','流量','散布','大小随机','纹理','压感尺寸','压感不透明度','锥度','锥度起笔长度','锥度收笔长度','平滑','湿边','颜色动态','双笔刷'],
        gopaint_set: ['尺寸','间距','不透明度','散布','大小随机','纹理','压感尺寸','压感不透明度','锥度','锥度起笔长度','锥度收笔长度','平滑','湿边','颜色动态','双笔刷'], gopaint_abr: ['尺寸','间距','不透明度','纹理']
      };
      const reason = {
        abr: 'ABR 支持这些；纹理需配合 .pat 图案（目标 PS 里要有同名图案）',
        bru: '规则软网点可写入独立原纹理；匹配到的内置纹理可直接引用。其它自定义纹理按选项烘焙，实际笔触需验证',
        brushset: 'Procreate 原生双笔刷、倾斜/速度分开写出；不同引擎效果需验证',
        brush: 'Procreate 原生双笔刷、倾斜/速度分开写出；不同引擎效果需验证',
        kbundle: 'Krita 重建时优先保留源压感曲线；颜色随机按像素画笔近似，其他颜色驱动需手动调整',
        gbr: 'GBR 保存笔尖图像，v2 单元头记录整数间距，不保存独立硬度。单独灰度笔尖可近似每印流量，配套 .gtp 则由工具控制流量',
        gih: '完整原管道整包导出可保留选帧方式。按支导出或只选部分会拆分。GIH 不保存独立硬度。单独灰度笔尖可近似每印流量，配套 .gtp 则由工具控制流量',
        prbr: '圆度烘入内嵌笔尖，双笔和纹理未完整映射',
        gdyn: 'GIMP 动态需要另选笔尖，重建不保留原生曲线和最小值',
        bs: 'MediBang 脚本由静态参数重新生成，不保留原始 Lua、双笔和自定义笔尖',
        myb: '当前MyPaint导出不写入自定义采样笔尖、双笔或纹理图；速度、倾斜、方位角与随机动态按近似传感器写入，笔触待验证',
        ibispaint: '爱笔思画无模板 .ipv 导出笔尖图（最大 512px 灰阶）与试画参数（含基础压感、速度、起收笔、水彩混色、抖动、轮廓和部分混合模式）。返回图库时触发官方原创图案上传并可注册为自定义笔刷。导出包将自定义纹理另存为 *_纹理.ipv。仅生成单个图案时，部分单笔的逐笔尖纹理可合成到笔尖。副笔可烘焙到主笔尖，不能独立调整。单笔未启用不透明度控制时，可按 Photoshop 最小流量或 Procreate 正向流量压感幅度，将流量压感近似写入不透明度压感，连续叠色效果可能变化。部分 Procreate 密集双笔会模拟起收笔，部分湿边会沿笔迹加强边缘，无法模拟颜料实际扩散',
        painter: 'Painter写出基础XML和有损JPEG笔尖；独立材质及复杂引擎未还原',
        sai2: opts?.sai2Native ? '原生散布工具组，基础尺寸和浓度已实绘验证，数位笔压感待验证' : 'SAI2输出 SAIv2/settings 目录树（拖进去即用）；参数记录仅为兼容文本，新版原生.saitdat工具预设尚未验证',
        png: 'PNG 只导出笔尖图 + 参数文本',
        medibang: 'MediBang 只写基础字段', mbini: 'MediBang 云笔刷只写基础字段',
        gobrush: '天生会画保留原样单支，重建映射主要数值和已知独立压力曲线；原生笔触待验证',
        gopaint_set: '天生会画组写了主要数值参数',
        gopaint_abr: '天生会画 ABR 只写基础参数'
      };
      const lines = [];
      lines.push('转换差异报告（参数级，自动生成）');
      lines.push('========================================');
      lines.push('状态：原样保留 / 原生结构 / 参数映射 / 近似 / 未完整写入 / 丢失');
      lines.push('说明：参数映射不保证笔触一致；ABR/Procreate 支持原生双笔刷，画世界默认单条输出，无法内嵌副笔时回退到静态合成或仅主笔（另可选主笔+辅助条目）。');
      lines.push('');
      for (const requestedTarget of targets) {
        const target = reportTarget(requestedTarget);
        const keep = support[target] || [];
        const rawCache = new WeakMap();
        const keptPipes = keptGihPipes(brushList, target, opts, rawCache);
        if (isSutTarget(target)) brushList.forEach(function (b) {
          const list = sutSelection(b, brushList, opts);
          const raw = !!rawSutGroup(b, list, opts);
          rawCache.set(b, raw || (sutPatchGroup(b, list, opts || {}) ? 'patch' : false));
        });
        lines.push('【目标格式：' + (requestedTarget === 'udongman' ? '优动漫 / CSP（ABR兼容）' : requestedTarget === 'udongman_sut' ? '优动漫 / CSP 原生 .sut（实验）' : requestedTarget === 'udongman_mtd' ? '优动漫 / .mtd 绘画助手包（实验）' : target) + '】');
        if (requestedTarget === 'udongman') lines.push('  兼容说明：导出ABR，不是原生SUT；在子工具面板导入，动态/混色/双笔/纹理效果需目标软件核对。');
        if (requestedTarget === 'udongman_sut') lines.push(brushList.every(b => rawCache.get(b) === true) ? '  兼容说明：原生 SUT 完整选择且未改动，整个文件原样保留。' : '  兼容说明：原生SUT导出（实验）；未改动的完整原生SUT可原样保留；重建时有图主笔尖/纹理写入单色素材，无笔尖图时用内置圆形；部分压感可按来源映射，复杂动态、彩色和混合仍需核对。');
        if (requestedTarget === 'udongman_mtd') lines.push('  兼容说明：.mtd=zip+sut绘画助手素材包（实验，未真机验证）；素材与参数限制同.sut目标；无笔尖图时用内置圆形；如绘画助手拒绝导入请改用.sut或ABR兼容目标。');
        if (reason[target]) lines.push('  说明：' + reason[target]);
        let lostTotal = 0, keptTotal = 0, manualTotal = 0, fallbackBaked = 0, fallbackMain = 0;
        let goPaintPending = 0, goPaintMain = 0;
        brushList.forEach(function (b, i) {
          const sprayGroup = gimpGroupReport(b, requestedTarget, opts);
          const goPaintDual = target === 'gobrush' ? goPaintDualPreview(b, requestedTarget, opts, rawCache) : null;
          if (goPaintDual?.route === 'pending' || goPaintDual?.route === 'pendingNative' || goPaintDual?.route === 'pendingNativeStructure') goPaintPending++;
          else if (goPaintDual?.route === 'main') goPaintMain++;
          const fallback = bruReportFallback(b, target, opts);
          const dualRoute = fallback ? fallback.route : bruDualRoute(b, target, opts);
          if (fallback) {
            if (dualRoute === 'bake') fallbackBaked++;
            else fallbackMain++;
          }
          const has = [], lost = [], manual = [];
          const approx = [];
          for (const [label, text, approximate] of [...ipvReportRisks(b, target), ...cspReportRisks(b, target, brushList, opts, rawCache), ...sourceRisks(b, target, opts, keptPipes)]) {
            (approximate === true ? approx : lost).push(label + '(' + text + ')');
            lostTotal++;
          }
          for (const text of abrTransferWarnings([b], target, opts)) { lost.push(text); lostTotal++; }
          for (const text of kritaFlowWarnings([b], target, opts)) { lost.push(text); lostTotal++; }
          for (const text of bruPcPressureWarnings([b], target, opts)) { lost.push('画世界压感(' + text + ')'); lostTotal++; }
          for (const f of reportFields(fields, target, b, opts, dualRoute)) {
            const v = reportValue(b, f);
            if (!reportFieldPresent(v, f[1], target)) continue;
            let text = f[2] ? f[2](v) : String(v);
            if (f[0] === '双笔刷') text = dualDesc(b);
            if (f[1] === 'angleJitterDeg' && b.source === 'abr') text = Math.round(v) + '%（PS）';
            const status = f[3]?.status || conversionStatus(b, requestedTarget, f[1], keep.indexOf(f[0]) >= 0, opts, rawCache, dualRoute, fallback, goPaintDual, sprayGroup);
            if (status === '未启用') continue;
            const entry = f[0] + '(' + text + ')：' + status;
            if (/^(兼容参数|配套)/.test(status)) { manual.push(entry); manualTotal++; }
            else if (/^(原样|原生|参数映射)/.test(status)) { has.push(entry); keptTotal++; }
            else if ((target === 'myb' || target === 'kbundle' ||
                ['textureDepth','pressureFlow','pressureOpacity'].includes(f[1])) && status.startsWith('近似')) { approx.push(entry); lostTotal++; }
            else { lost.push(entry); lostTotal++; }
          }
          /* 【第302轮（作者：Claude）R302-04】Procreate 自定义压感曲线：以前不读，这里逐条说清去向 */
          pressureCurveReport(b, target).forEach(function (e) {
            if (target === 'myb' && e.approximate) {
              approx.push(e.text); lostTotal++; return;
            }
            if (e.kept) { has.push(e.text); keptTotal++; } else { lost.push(e.text); lostTotal++; }
          });
          dualBlendReport(b, target, dualRoute).forEach(function (e) {
            if (e.kept) { has.push(e.text); keptTotal++; } else { lost.push(e.text); lostTotal++; }
          });
          canvasBlendReport(b, target).forEach(function (e) {
            if (e.kept) { has.push(e.text); keptTotal++; } else { lost.push(e.text); lostTotal++; }
          });
          lines.push('  ' + (i + 1) + '. ' + (b.name || '未命名'));
          /* 【第190轮】内置纹理库补位要在参数报告里明说：只有 textureGray 带
             builtinTexture 时才加这一行；源文件自带像素（_patternPixels / grain 等）
             与无纹理都不加，避免把用户自己的纹理误标成「画世界自带」。 */
          const texSrc = b.texAssetId && !b._patternPixels && !b._grainRgba && !(b.grain && b.grain.rgba)
            ? textureGray(b) : null;
          if (texSrc && texSrc.builtinTexture) {
            lines.push('     纹理：内置库 ' + texSrc.builtinTexture + '（画世界自带，非源文件自带像素）');
          }
          lines.push('     写入：' + (has.length ? has.join('、') : '（基础字段）'));
          if (approx.length) lines.push('     近似：' + approx.join('、'));
          if (lost.length) lines.push('     丢失：' + lost.join('、'));
          if (manual.length) lines.push('     旁带/手动设置：' + manual.join('、'));
        });
        // 跨批次汇总降级笔刷，不从可能含换行的用户名称里匹配。
        if (summary) {
          if (fallbackBaked) summary.bruFallbackBaked = (summary.bruFallbackBaked || 0) + fallbackBaked;
          if (fallbackMain) summary.bruFallbackMain = (summary.bruFallbackMain || 0) + fallbackMain;
          if (goPaintPending) summary.goPaintDualPending = (summary.goPaintDualPending || 0) + goPaintPending;
          if (goPaintMain) summary.goPaintDualMain = (summary.goPaintDualMain || 0) + goPaintMain;
        }
        lines.push('  小结：写入参数 ' + keptTotal + ' 项，近似/未完整写入/丢失 ' + lostTotal + ' 项' + (manualTotal ? '，另有旁带/手动设置 ' + manualTotal + ' 项' : ''));
        if (requestedTarget === 'udongman') lines.push('  手动补全建议：通过子工具/工具组面板导入ABR后检查尺寸、间距与纹理，不把PS图案安装步骤视为优动漫原生流程。');
        else if (requestedTarget === 'udongman_sut' && !brushList.every(b => rawCache.get(b))) lines.push('  手动补全建议：重建的笔刷导入后核对素材、纹理强度/比例，并在「子工具详情」面板核对压感等动态。');
        else if (requestedTarget === 'udongman_mtd') lines.push('  手动补全建议：双击 .mtd 用绘画助手导入，核对素材及动态；如绘画助手拒绝导入请改用 .sut 或 ABR 兼容目标。');
        else if (target === 'sai2' && opts?.sai2Native) lines.push('  按包内说明在设置副本中登记原生工具组。');
        else if (MANUAL_ADVICE[target]) lines.push('  手动补全建议：' + MANUAL_ADVICE[target]);
        lines.push('');
      }
      return lines.join(NL);
    }

    return {
      makeInstallScripts,
      conversionStatus,
      buildCompareHtml,
      tipSourceAudit,
      tipSourceHint,
      canvasBlendReport,
      abrTransferWarnings,
      kritaFlowWarnings, cspPcFlowWarnings,
      bruPcPressureWarnings,
      brushLossReport
    };
  }

  const api = { create, cspExportWarnings, sourceExportWarnings, kritaTextureOffsetRisks, KRITA_BRU_SUBTRACT_WARNING };
  if (typeof module !== "undefined" && module.exports && typeof process !== "undefined") module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { convertReport: api });
})(typeof globalThis !== "undefined" ? globalThis : this);
