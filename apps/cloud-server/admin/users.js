const MiB = 1024 * 1024;
const GiB = 1024 * 1024 * 1024;
const numbers = new Intl.NumberFormat("zh-CN");

function formatBytes(bytes) {
    if (bytes >= GiB) return `${(bytes / GiB).toFixed(2)} GB`;
    if (bytes >= MiB) return `${(bytes / MiB).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${bytes} B`;
}

function formatTime(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.valueOf())) return "—";
    return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
}

/** 云服务管理后台「用户管理」模块：账号列表、空间配额调整、禁用/启用、强制下线、清理云副本、删除账号与一次性注册码。 */
export function setupUsersAdmin(request, getSession) {
    const $ = (id) => document.getElementById(id);
    const searchForm = $("user-search-form");
    const searchInput = $("user-search-input");
    const inviteForm = $("reg-invite-form");
    const inviteNote = $("reg-invite-note");
    const registrationToggle = $("users-registration-enabled");
    const quotaPanel = $("user-quota-panel");
    const quotaForm = $("user-quota-form");
    const quotaMiB = $("user-quota-mib");
    let latestQuery = "";
    let loadToken;
    let editingUser = null;
    let editorToken;
    let latestData = null;

    function setMessage(id, text, error = false) {
        const node = $(id);
        node.textContent = text;
        node.toggleAttribute("data-error", error);
    }

    function closeQuotaEditor() {
        editorToken = undefined;
        editingUser = null;
        quotaPanel.hidden = true;
        quotaForm.reset();
    }

    function openQuotaEditor(user) {
        editorToken = Symbol();
        editingUser = user;
        $("user-quota-title").textContent = `调整「${user.username}」的云空间上限`;
        $("user-quota-hint").textContent = `当前已用 ${formatBytes(user.usedBytes)}，全局默认上限 ${formatBytes(latestData.defaultWorkspaceBytes)}（可设范围 1 MB ～ ${formatBytes(latestData.totalBytes)}）。`;
        quotaMiB.max = String(Math.max(1, Math.floor(latestData.totalBytes / MiB)));
        quotaMiB.value = String(Math.max(1, Math.round(user.effectiveWorkspaceBytes / MiB)));
        quotaPanel.hidden = false;
        quotaMiB.focus();
        quotaMiB.select();
    }

    function render(data) {
        latestData = data;
        const { summary, defaultWorkspaceBytes, registrationEnabled, users, registrationInvites } = data;
        const cards = [
            ["注册账号", numbers.format(summary.totalUsers), summary.disabledUsers ? `其中 ${numbers.format(summary.disabledUsers)} 个已禁用` : "全部处于正常状态"],
            ["在线会话", numbers.format(summary.activeSessions), registrationEnabled ? "公开注册已开启" : "公开注册已关闭（可发注册码）"],
            ["账号云占用", formatBytes(summary.usedBytes), `默认单工作区上限 ${formatBytes(defaultWorkspaceBytes)}`],
        ];
        $("users-summary").replaceChildren(...cards.map(([title, value, note]) => {
            const card = document.createElement("article");
            card.append(element("h2", title), element("strong", value), element("small", note));
            return card;
        }));
        registrationToggle.checked = Boolean(registrationEnabled);

        // 有效一次性注册码列表
        const inviteList = $("reg-invite-list");
        if (!registrationInvites.length) {
            inviteList.replaceChildren(element("p", "暂无有效的一次性注册码。", "hint"));
        } else {
            inviteList.replaceChildren(...registrationInvites.map((inv) => {
                const row = element("div", undefined, "user-invite-row");
                const info = document.createElement("div");
                info.append(
                    element("code", inv.codeHint),
                    element("small", `${inv.note ? ` ${inv.note} · ` : " "}有效至 ${formatTime(inv.expiresAt)}`, "hint"),
                );
                const cancel = element("button", "取消", "secondary");
                cancel.type = "button";
                cancel.addEventListener("click", () => void mutate(
                    () => request(`registration-invites/${inv.id}`, { method: "DELETE" }),
                    "reg-invite-message",
                    "一次性注册码已取消。",
                ));
                row.append(info, cancel);
                return row;
            }));
        }

        // 用户列表
        const body = document.createDocumentFragment();
        for (const user of users) {
            const tr = document.createElement("tr");
            const nameCell = document.createElement("td");
            const metaParts = [];
            if (user.email && user.email !== user.username) metaParts.push(user.email);
            if (user.huaweiLinked) metaParts.push("华为账号");
            metaParts.push(`注册于 ${formatTime(user.createdAt)}`);
            nameCell.append(element("strong", user.username), document.createElement("br"), element("small", metaParts.join(" · "), "hint"));

            const statusBadge = element("span", user.disabled ? "已禁用" : "正常", user.disabled ? "badge badge-danger" : "badge badge-ok");
            const statusCell = document.createElement("td");
            statusCell.append(statusBadge);

            const wsText = `个人 ${user.personalWorkspaces} · 协作 ${user.ownedSharedWorkspaces + user.joinedSharedWorkspaces}`;
            const quotaLabel = `${formatBytes(user.usedBytes)} / ${formatBytes(user.effectiveWorkspaceBytes)}`;
            const quotaCell = document.createElement("td");
            quotaCell.append(
                element("span", quotaLabel),
                document.createElement("br"),
                element("small", user.workspaceBytesOverride !== null ? "自定义配额" : "全局默认", "hint"),
            );

            const actions = document.createElement("td");
            const group = element("div", undefined, "user-actions");

            const quotaBtn = element("button", "调空间", "secondary");
            quotaBtn.type = "button";
            quotaBtn.addEventListener("click", () => openQuotaEditor(user));

            const logoutBtn = element("button", "强制下线", "secondary");
            logoutBtn.type = "button";
            logoutBtn.disabled = user.activeSessions === 0;
            logoutBtn.addEventListener("click", () => void mutate(
                () => request(`users/${user.id}/logout`, { method: "POST" }),
                "users-message",
                `已强制下线 ${user.username} 的全部登录会话。`,
            ));

            const toggleBtn = element("button", user.disabled ? "启用" : "禁用", "secondary");
            toggleBtn.type = "button";
            toggleBtn.addEventListener("click", () => {
                if (!user.disabled && !window.confirm(`确认禁用账号「${user.username}」？禁用后将立即断开其同步并拒绝新登录。`)) return;
                void mutate(
                    () => request(`users/${user.id}/status`, {
                        method: "PUT",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ disabled: !user.disabled }),
                    }),
                    "users-message",
                    user.disabled ? `已重新启用账号 ${user.username}。` : `已禁用账号 ${user.username} 并断开其在线连接。`,
                );
            });

            const clearBtn = element("button", "清理云副本", "secondary danger");
            clearBtn.type = "button";
            clearBtn.addEventListener("click", () => {
                if (!window.confirm(`确认清理「${user.username}」自有工作区的全部云端记录与素材？不会删除用户本机副本。`)) return;
                void mutate(
                    () => request(`users/${user.id}/clear`, { method: "POST" }),
                    "users-message",
                    `已清理 ${user.username} 的云端副本，待巡检自动回收磁盘空间。`,
                );
            });

            const deleteBtn = element("button", "删除", "secondary danger");
            deleteBtn.type = "button";
            deleteBtn.addEventListener("click", () => {
                if (!window.confirm(`确认永久删除账号「${user.username}」？其自有云工作区将被清空并删除，且不可撤销。`)) return;
                void mutate(
                    () => request(`users/${user.id}`, { method: "DELETE" }),
                    "users-message",
                    `已删除账号 ${user.username}。`,
                );
            });

            const credits = element("button", "额度", "secondary");
            credits.onclick = () => openCredits(user);
            group.append(credits, quotaBtn, logoutBtn, toggleBtn, clearBtn, deleteBtn);
            actions.append(group);

            tr.append(
                nameCell,
                statusCell,
                element("td", wsText),
                quotaCell,
                element("td", [user.credits.available, user.credits.frozen, user.credits.spent].join(" / ") + ` · token 剩余 ${user.credits.tokenBalance} / 已用 ${user.credits.tokenSpent}`),
                element("td", String(user.activeSessions)),
                element("td", formatTime(user.lastActiveAt)),
                actions,
            );
            body.append(tr);
        }
        $("user-rows").replaceChildren(body);
        setMessage("users-list-message", users.length ? "" : latestQuery ? "未找到匹配的账号。" : "暂无已注册账号。");
        if (editingUser) {
            const refreshed = users.find((item) => item.id === editingUser.id);
            if (!refreshed) closeQuotaEditor();
            else editingUser = refreshed;
        }
    }

    async function load(query = latestQuery) {
        const active = getSession();
        if (!active) return;
        latestQuery = query;
        const token = loadToken = Symbol();
        try {
            const suffix = query ? `?${new URLSearchParams({ q: query })}` : "";
            const data = await request(`users${suffix}`, {}, active);
            if (getSession() === active && loadToken === token) render(data);
        } catch (error) {
            if (getSession() === active && loadToken === token) setMessage("users-list-message", error.message, true);
        }
    }

    async function mutate(action, messageId, successText) {
        const active = getSession();
        if (!active) return;
        const listAtStart = loadToken;
        setMessage(messageId, "处理中…");
        try {
            const data = await action();
            if (getSession() !== active) return;
            if (data?.users && !latestQuery && listAtStart === loadToken) {
                loadToken = Symbol(); // 不让修改前已发出的读取回执覆盖新数据。
                render(data);
            } else await load(); // 修改回执是全量列表；筛选中必须按当前关键字刷新。
            if (getSession() !== active) return;
            setMessage(messageId, successText);
            return data;
        } catch (error) {
            if (getSession() === active) setMessage(messageId, error.message, true);
        }
    }

    $("users-refresh").addEventListener("click", () => {
        setMessage("users-message", "");
        void load();
    });

    searchForm.addEventListener("submit", (event) => {
        event.preventDefault();
        setMessage("users-message", "");
        void load(searchInput.value.trim());
    });

    registrationToggle.addEventListener("change", async () => {
        const next = registrationToggle.checked;
        registrationToggle.disabled = true;
        const result = await mutate(
            () => request("users/registration", {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ registrationEnabled: next }),
            }),
            "reg-invite-message",
            next ? "已开放公开账号注册。" : "已关闭公开账号注册，新用户需使用一次性注册码。",
        );
        registrationToggle.disabled = false;
        if (!result) registrationToggle.checked = !next;
    });

    inviteForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const result = await mutate(
            () => request("registration-invites", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ note: inviteNote.value.trim() }),
            }),
            "reg-invite-message",
            "一次性注册码已生成（24 小时有效），请立即复制发给新用户。",
        );
        if (result?.invite?.code) {
            inviteNote.value = "";
            registrationToggle.checked = false;
            registrationToggle.disabled = false;
            $("reg-invite-issued").hidden = false;
            $("reg-invite-code").value = result.invite.code;
        }
    });

    $("reg-invite-copy").addEventListener("click", async () => {
        const value = $("reg-invite-code").value;
        if (!value) return;
        try {
            await navigator.clipboard.writeText(value);
            setMessage("reg-invite-message", "一次性注册码已复制到剪贴板。");
        } catch {
            $("reg-invite-code").focus();
            $("reg-invite-code").select();
            setMessage("reg-invite-message", "请手动复制已选中的注册码。");
        }
    });

    quotaForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (!editingUser) return;
        const mib = Number(quotaMiB.value);
        if (!Number.isSafeInteger(mib) || mib < 1) {
            setMessage("users-message", "请输入有效的正整数空间上限（MB）。", true);
            return;
        }
        const target = editingUser;
        const token = editorToken;
        const result = await mutate(
            () => request(`users/${target.id}/quota`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ workspaceBytes: mib * MiB }),
            }),
            "users-message",
            `已将 ${target.username} 的单工作区云空间上限调整为 ${mib} MB。`,
        );
        if (result && token === editorToken) closeQuotaEditor();
    });

    $("user-quota-reset").addEventListener("click", async () => {
        if (!editingUser) return;
        const target = editingUser;
        const token = editorToken;
        const result = await mutate(
            () => request(`users/${target.id}/quota`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ workspaceBytes: null }),
            }),
            "users-message",
            `已将 ${target.username} 恢复为全局默认云空间上限。`,
        );
        if (result && token === editorToken) closeQuotaEditor();
    });

    $("user-quota-cancel").addEventListener("click", () => closeQuotaEditor());

    const settings = $("trial-settings");
    const referralForm = $("referral-settings");
    const change = $("credit-change");
    const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    let target;
    async function openCredits(user) {
        target = user;
        $("credit-name").textContent = user.username + " · 额度流水";
        $("credit-panel").hidden = false;
        $("credit-history").replaceChildren();
        change.reset();
        change.elements.delta.focus();
        setMessage("credit-message", "读取中…");
        try {
            const rows = await request("users/" + user.id + "/credits");
            if (target !== user) return;
            setMessage("credit-message", rows.length ? "" : "暂无流水");
            for (const row of rows) {
                const tr = element("tr");
                const token = row.unit === "token";
                const state = row.state === "pending" ? (token ? "生成中" : "冻结 " + row.reserved) : row.state === "released" ? (token ? "未扣费" : "已释放") : "已结算";
                const usage = row.textUsage;
                const detail = [row.reason, usage && `输入 ${usage.input} / 输出 ${usage.output} token`, row.kind === "audio" && `朗读 ${row.tokens} token`].filter(Boolean).join(" · ");
                for (const label of [formatTime(row.time), [row.pool,row.model].filter(Boolean).join(" / "), state, row.delta + (token ? " token" : " 点"), detail]) {
                    tr.append(element("td", label));
                }
                $("credit-history").append(tr);
            }
        } catch (error) {
            if (target === user) setMessage("credit-message", error.message, true);
        }
    }
    $("credit-close").onclick = () => { target = undefined; $("credit-panel").hidden = true; };
    change.onsubmit = async event => {
        event.preventDefault();
        const user = target;
        const delta = change.elements.delta.valueAsNumber;
        const unit = change.elements.unit.value;
        if (!user || !window.confirm(`确认调整「${user.username}」的额度 ${delta} ${unit === "token" ? "token" : "生图体验点"}？`)) return;
        const button = change.querySelector("button");
        button.disabled = true;
        try {
            await request("users/" + user.id + "/credits", json("POST", { unit, delta, reason: change.elements.reason.value }));
            if (target === user) await openCredits(user);
            await load();
        } catch (error) {
            if (target === user) setMessage("credit-message", error.message, true);
        } finally { button.disabled = false; }
    };
    async function trialSettings(save = false) {
        const active = getSession();
        const button = settings.querySelector("button");
        button.disabled = true;
        const { enabled, gifting, gift, tokenGifting, tokenGift } = settings.elements;
        try {
            if (save) await request("trial/settings", json("PUT", { enabled: enabled.checked, gifting: gifting.checked, gift: gift.valueAsNumber, tokenGifting: tokenGifting.checked, tokenGift: tokenGift.valueAsNumber }));
            const values = await request("trial/settings");
            if (getSession() !== active) return;
            enabled.checked = values.enabled;
            gifting.checked = values.gifting;
            gift.value = values.gift;
            tokenGifting.checked = values.tokenGifting;
            tokenGift.value = values.tokenGift;
            setMessage("trial-message", save ? "已保存" : "");
            button.disabled = false;
        } catch (error) {
            if (getSession() === active) setMessage("trial-message", error.message, true);
        }
    }
    settings.onsubmit = event => { event.preventDefault(); void trialSettings(true); };

    async function referralSettings(save = false) {
        const active = getSession();
        const button = referralForm.querySelector("button");
        button.disabled = true;
        const { enabled, points, tokens, maxUses, windowHours, shareUrl } = referralForm.elements;
        try {
            const values = save
                ? await request("trial/referral", json("PUT", {
                    enabled: enabled.checked,
                    points: points.valueAsNumber,
                    tokens: tokens.valueAsNumber,
                    maxUses: maxUses.valueAsNumber,
                    windowHours: windowHours.valueAsNumber,
                    shareUrl: shareUrl.value.trim(),
                }))
                : await request("trial/referral");
            if (getSession() !== active) return;
            enabled.checked = values.enabled;
            points.value = values.points;
            tokens.value = values.tokens;
            maxUses.value = values.maxUses;
            windowHours.value = values.windowHours;
            shareUrl.value = values.shareUrl || "";
            $("referral-stats").textContent = `累计已成功邀请 ${numbers.format(values.totalReferrals)} 次，双边共发放 ${numbers.format(values.totalPointsGranted)} 体验点、${numbers.format(values.totalTokensGranted)} token。`;
            setMessage("referral-message", save ? "已保存邀请配置" : "");
            button.disabled = false;
        } catch (error) {
            if (getSession() === active) {
                setMessage("referral-message", error.message, true);
                button.disabled = false;
            }
        }
    }
    referralForm.onsubmit = event => { event.preventDefault(); void referralSettings(true); };

    return {
        open() {
            void load();
            void trialSettings();
            void referralSettings();
        },
        reset() {
            target = undefined;
            $("credit-panel").hidden = true;
            $("credit-history").replaceChildren();
            settings.reset();
            referralForm.reset();
            $("referral-stats").textContent = "";
            setMessage("referral-message", "");
            change.reset();
            latestQuery = "";
            latestData = null;
            searchInput.value = "";
            inviteNote.value = "";
            registrationToggle.checked = false;
            registrationToggle.disabled = false;
            $("reg-invite-issued").hidden = true;
            $("reg-invite-code").value = "";
            closeQuotaEditor();
            $("users-summary").replaceChildren();
            $("reg-invite-list").replaceChildren();
            $("user-rows").replaceChildren();
            setMessage("users-message", "");
            setMessage("users-list-message", "");
            setMessage("reg-invite-message", "");
        },
    };
}
