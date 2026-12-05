use crate::{
    agent::{self, Result, TurnMode},
    overhead,
    review::{Anchor, Feedback, RecheckStatus, Review, Revision},
};
use rusqlite::Connection;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Accepted,
    Rejected,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Choice {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent: bool,
    pub status: Decision,
    pub comment: String,
}

impl Choice {
    fn final_skip(&self) -> bool {
        self.status == Decision::Rejected && !self.agent && self.comment.trim().is_empty()
    }
}

#[cfg(test)]
#[test]
fn only_a_human_skip_without_a_comment_is_final() {
    let mut choice = Choice { agent: false, status: Decision::Rejected, comment: " \n".into() };
    assert!(choice.final_skip());
    choice.agent = true;
    assert!(!choice.final_skip());
    choice.agent = false;
    choice.comment = "Пока действует прежний контракт".into();
    assert!(!choice.final_skip());
    choice.comment.clear();
    choice.status = Decision::Accepted;
    assert!(!choice.final_skip());
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum Scope {
    Within,
    Outside,
    Unclear,
}
#[derive(Debug, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum Cost {
    Proportionate,
    Excessive,
    Unclear,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Assessment {
    scope: Scope,
    scope_reason: String,
    cost: Cost,
    cost_reason: String,
    next_step: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duplicate_of: Option<usize>,
}

impl Assessment {
    pub fn within_scope(&self) -> bool {
        matches!(self.scope, Scope::Within)
    }

    pub fn outside_scope(&self) -> bool {
        matches!(self.scope, Scope::Outside)
    }

    pub fn duplicate_of(&self) -> Option<usize> {
        self.duplicate_of
    }
}

pub const DUPLICATE_RULE: &str = "Сравни находки по первопричине, наблюдаемому последствию и минимальной правке. Формулировки могут различаться: если одно изменение устраняет одну и ту же проблему в обоих описаниях, оставь одну находку. Совпадения темы, блока или строк кода недостаточно. Два разных нарушения или независимые случаи оставляй отдельными.";
pub const SKIPPED_FINDING_RULE: &str = "Сверяй кандидата с пропущенными замечаниями по смыслу. final_skip=true означает, что инженер окончательно пропустил замечание без комментария. Исключи ту же проблему даже при новой формулировке, другом блоке, изменении снимка или новых доказательствах для той же проблемы. Не поднимай её как риск, вопрос или пробел в тестах. Самостоятельная проблема с другой первопричиной или отдельным нарушением остаётся новой. Для остальных пропусков сравни комментарий и прежний снимок с текущими доказательствами. Верни замечание только при новых проверяемых основаниях: объясни, что изменилось и почему прежняя причина пропуска больше не подходит. При недостатке данных сохрани пропуск.";

pub fn latest_choice(revisions: &[Revision], index: usize) -> Option<(&Revision, &Choice)> {
    revisions.iter().rev().find_map(|revision| revision.decisions.get(&index).map(|choice| (revision, choice)))
}

pub fn skipped_findings(review: &Review) -> Vec<Value> {
    review.feedback.iter().enumerate().filter_map(|(index, note)| {
        let (revision, choice) = latest_choice(&review.revisions, index)?;
        (choice.status == Decision::Rejected).then(|| json!({
            "number":index + 1, "block":note.block, "text":note.text, "anchors":note.anchors,
            "comment":choice.comment, "by_agent":choice.agent, "final_skip":choice.final_skip(), "skipped_at_snapshot":revision.tree,
        }))
    }).collect()
}

pub fn eligible(revision: &Revision, index: usize) -> bool {
    if let Some(check) = revision.focus.get(&format!("note/{index}")).and_then(|h| h.iter().rev().find(|t| t.recheck)) {
        return check.verdict != crate::focus::Verdict::Fixed;
    }
    !revision
        .report
        .rechecks
        .iter()
        .any(|row| row.note == index + 1 && row.status == RecheckStatus::Fixed)
}

pub fn clarification_pending(review: &Review, revision: &Revision, index: usize) -> bool {
    if let Some(turn) = revision.focus.get(&format!("note/{index}")).and_then(|turns| turns.iter().rev().find(|t| t.clarify)) {
        return turn.verdict == crate::focus::Verdict::Unknown;
    }
    let Some(note) = review.feedback.get(index) else { return false };
    let Some(origin) = review.revisions.iter().find(|item| item.id == note.revision) else { return false };
    let kind = if let Some(finding) = note.finding {
        origin.additional_review.as_ref().and_then(|extra| extra.findings.get(finding)).and_then(|finding| finding.kind)
    } else {
        note.source_key.as_deref().and_then(|key| key.strip_prefix("risk/"))
            .and_then(|index| index.parse::<usize>().ok())
            .and_then(|index| origin.layers.as_ref()?.risks.get(index)).and_then(|risk| risk.kind)
    };
    matches!(kind, Some(crate::review::FindingKind::Clarification))
}

pub fn read_findings(db: &Connection, review: &Review, offset: usize) -> Result<Value> {
    const PAGE_SIZE: usize = 10;
    let Some(revision) = review.revisions.last() else {
        return Ok(json!({"review_id":review.id,"task":review.task,"ready":false}));
    };
    let assessments: std::collections::BTreeMap<_, _> = overhead::list(db, &review.id, &revision.id)?.into_iter()
        .filter_map(|job| Some((job.block.strip_prefix("@note/")?.parse::<usize>().ok()?, job)))
        .collect();
    let unique: Vec<_> = review.feedback.iter().enumerate().filter(|(index, _)| {
        assessments.get(index).and_then(|job| job.assessment.as_ref()).and_then(Assessment::duplicate_of).is_none()
    }).collect();
    let findings: Vec<_> = unique.iter().skip(offset).take(PAGE_SIZE).map(|&(index, note)| {
        let job = assessments.get(&index);
        let assessment = job.and_then(|job| job.assessment.as_ref());
        let decision = revision.decisions.get(&index).or_else(|| {
            review.revisions.iter().rev().find_map(|rev| rev.decisions.get(&index)).filter(|choice| choice.status == Decision::Rejected)
        });
        let status = if !eligible(revision, index) { "fixed" }
        else if decision.is_some_and(|choice| choice.status == Decision::Rejected) { "skipped" }
        else if assessment.is_some_and(Assessment::outside_scope) { "outside_scope" }
        else if assessment.is_some_and(|a| !a.within_scope()) { "needs_clarification" }
        else if clarification_pending(review, revision, index) { "needs_clarification" }
        else if decision.is_some_and(|choice| choice.status == Decision::Accepted) { "in_task" }
        else { "undecided" };
        let latest_check = revision.focus.get(&format!("note/{index}")).and_then(|turns| turns.last());
        let recheck = revision.report.rechecks.iter().find(|row| row.note == index + 1);
        let origin = review.revisions.iter().find(|row| row.id == note.revision);
        let anchors: Vec<_> = note.anchors.iter().filter(|anchor| origin.is_some_and(|row| {
            row.sources.iter().any(|source| source.verified && source.anchor == **anchor)
        })).collect();
        json!({"number":index + 1,"block":note.block,"status":status,"text":note.text,
            "assessment_state":job.map(|job| job.state.as_str()),"assessment":assessment,
            "engineer_comment":decision.map(|choice| &choice.comment),
            "latest_verdict":latest_check.map(|turn| json!({"verdict":turn.verdict,"reasoning":turn.reasoning,"snapshot":turn.snapshot})),
            "recheck":recheck,"source_snapshot":origin.map(|row| &row.tree),"anchors":anchors})
    }).collect();
    let end = offset.saturating_add(findings.len());
    Ok(json!({"ready":true,"review_id":review.id,"task":review.task,"branch":review.source_branch,"snapshot":revision.tree,
        "version":review.revisions.len(),"acceptance_limit":revision.report.acceptance_limit,
        "findings":findings,"total":unique.len(),"next_offset":(end < unique.len()).then_some(end)}))
}

fn sources(db: &Connection, review: &str, revision: &Revision) -> Result<Vec<Feedback>> {
    let mut candidates = Vec::new();
    let mut add = |source_key, block: &str, text: String, anchors: &[Anchor], finding| {
        candidates.push(Feedback {
            revision: revision.id.clone(),
            block: block.into(),
            text,
            anchors: anchors.to_vec(),
            finding,
            source_key: Some(source_key),
            addressed_in: None,
        });
    };
    if let Some(extra) = &revision.additional_review {
        for (i, item) in extra.findings.iter().enumerate() {
            add(
                format!("extra/{i}"),
                "",
                format!("{}\n\n{}", item.title, item.explanation),
                &item.anchors,
                Some(i),
            );
        }
    }
    if let Some(layers) = &revision.layers {
        if let Some(quality) = &layers.quality {
            for (index, finding) in quality.findings.iter().enumerate() {
                add(format!("quality/{index}"), &finding.block, format!("{} · {}\n{}", finding.category.label(), finding.observation, finding.consequence),
                    &finding.anchors, None);
            }
        }
        for (index, risk) in layers.risks.iter().enumerate() {
            add(
                format!("risk/{index}"),
                &risk.block,
                format!("{}\n{}", risk.condition, risk.consequence),
                &risk.anchors,
                None,
            );
        }
    }
    for scenario in &revision.report.scenarios {
        if scenario.gap_supported(&revision.sources) {
            add(format!("gap/{}", scenario.id), &scenario.id, scenario.gap.clone(), &scenario.anchors, None);
        }
    }
    for result in overhead::list(db, review, &revision.id)? {
        if result.verdict.as_deref() == Some("overhead") {
            if let Some(comment) = result.comment {
                add(format!("overhead/{}", result.block), &result.block, comment, &[], None);
            }
        }
    }
    Ok(candidates)
}

pub fn restore_legacy_sources(review: &mut Review, db: &Connection) -> Result<()> {
    for note in review.feedback.iter_mut().filter(|note| note.source_key.is_none()) {
        if let Some(index) = note.finding {
            note.source_key = Some(format!("extra/{index}"));
        }
    }
    for revision in &review.revisions {
        let legacy = review.feedback.iter_mut().filter(|note| note.source_key.is_none() && note.revision == revision.id);
        let mut legacy = legacy.peekable();
        if legacy.peek().is_none() { continue; }
        let candidates = sources(db, &review.id, revision)?;
        for note in legacy {
            // Older feedback kept the copied text but had no source key. Recover it only within its own saved revision.
            let mut matching = candidates.iter().filter(|candidate| candidate.finding.is_none()
                && candidate.block == note.block && candidate.text == note.text && candidate.anchors == note.anchors);
            note.source_key = matching.next().filter(|_| matching.next().is_none()).and_then(|candidate| candidate.source_key.clone())
                .or_else(|| Some("manual".into()));
        }
    }
    Ok(())
}

pub fn collect(review: &mut Review, db: &Connection) -> Result<bool> {
    let candidates = sources(db, &review.id, review.current()?)?;
    let mut changed = false;
    for candidate in candidates {
        if let Some(old) = review.feedback.iter_mut().find(|old| {
            old.revision == candidate.revision && old.source_key == candidate.source_key
        }) {
            if old.anchors.is_empty() && !candidate.anchors.is_empty() {
                old.anchors = candidate.anchors;
                changed = true;
            }
        } else {
            review.feedback.push(candidate);
            changed = true;
        }
    }
    Ok(changed)
}

pub fn assess(review: &Review, revision: &Revision, index: usize, profile: Option<&crate::review::ReviewProfile>, check: &dyn Fn() -> Result<()>) -> Result<(Assessment, String)> {
    let note = review.feedback.get(index).ok_or("Замечание не найдено.")?;
    let origin = review
        .revisions
        .iter()
        .find(|r| r.id == note.revision)
        .ok_or("Исходная версия не найдена.")?;
    let recheck = revision
        .report
        .rechecks
        .iter()
        .find(|r| r.note == index + 1);
    let report = serde_json::to_value(&origin.report).map_err(|e| e.to_string())?;
    let block = ["requirements", "decisions", "steps", "scenarios"]
        .iter()
        .filter_map(|k| report[*k].as_array())
        .flatten()
        .find(|b| b["id"] == note.block);
    let history_end = review.revisions.iter().position(|item| item.id == revision.id).map_or(0, |i| i + 1);
    let history = &review.revisions[..history_end];
    // Keep final skips in the comparison even if an old report marked the issue fixed.
    let candidates: Vec<_> = review.feedback.iter().take(index).enumerate()
        .filter_map(|(index, previous)| {
            let decision = latest_choice(history, index);
            let final_skip = decision.is_some_and(|(_, choice)| choice.final_skip());
            (final_skip || eligible(revision, index)).then(|| json!({
                "number":index + 1, "block":previous.block,
                "text":previous.text.chars().take(600).collect::<String>(),
                "anchors":previous.anchors.iter().take(3).collect::<Vec<_>>(),
                "decision":decision.map(|(version, choice)| json!({
                    "status":choice.status, "comment":choice.comment, "snapshot":version.tree,
                    "by_agent":choice.agent, "final_skip":final_skip,
                })),
            }))
        }).collect();
    let mut duplicate_ids: Vec<_> = candidates.iter().map(|candidate| candidate["number"].clone()).collect();
    duplicate_ids.push(serde_json::Value::Null);
    let mut schema = schemars::schema_for!(Assessment).to_value();
    schema["properties"]["duplicate_of"]["enum"] = json!(duplicate_ids);
    let context = json!({"task":review.task,"base":review.base,"snapshot":revision.tree,
        "finding":note,"earlier_findings":candidates,"original_snapshot":origin.tree,"original_block":block,"recheck":recheck,
        "engineer_answers":crate::layers::answers(review),
        "clarification":revision.focus.get(&format!("note/{index}")).and_then(|turns| turns.iter().rev().find(|turn| turn.clarify)),
        "original_finding":note.finding.and_then(|i| origin.additional_review.as_ref()?.findings.get(i)),
        "requirements":revision.report.requirements});
    let prompt = format!(
        "Независимо проверь одну находку и минимальную правку по git diff <base> <snapshot> и git show <snapshot>:<path>. Исходные ссылки могут относиться к original_snapshot. Сверь доводы из clarification с ТЗ и кодом. {duplicates} Проверь decision в earlier_findings. {skipped_rule} Для повтора с final_skip=true всегда укажи номер окончательно пропущенного замечания в duplicate_of, даже если раньше оно было отмечено как исправленное. Для остальных пропусков делай так только при действующих основаниях. Для прочих дублей выбери самый ранний подтверждённый номер. Для самостоятельной находки верни null. {scope} {evidence} Для находки, основанной лишь на недоступности материалов приёмки, используй outside и объясни, что подтверждать правку по этой причине не требуется. Оцени скоуп проблемы и минимальной правки раздельно от серьёзности. within только если scope_reason называет конкретный пункт ТЗ или прямую регрессию base → snapshot и объясняет, почему минимальная правка нужна здесь; within также допустим, чтобы убрать внесённое лишнее изменение. outside для дефекта отдельной задачи, старого дефекта без ухудшения, попутного рефакторинга или расширения контракта. Для outside объясни связь с отдельной задачей и в next_step оставь текущий diff без попутных правок. unclear, если связь не доказана; тогда задай вопрос о границе только если ответ изменит приёмку. Оцени cost и cost_reason отдельно. Только чтение.\n\n{context}",
        duplicates = DUPLICATE_RULE, skipped_rule = SKIPPED_FINDING_RULE,
        scope = crate::review::FINDING_SCOPE, evidence = crate::review::REVIEW_EVIDENCE,
    );
    let mut agent = agent::connect(&review.worktree, review, profile, Some(check))?;
    let thread = agent.open_thread(&review.worktree, TurnMode::Overhead)?;
    let response = agent.review(
        &review.worktree,
        &thread,
        prompt,
        schema,
        TurnMode::Overhead,
        &|_| {},
    )?;
    let mut result: Assessment = serde_json::from_str(&response).map_err(|e| e.to_string())?;
    if result.duplicate_of.is_some_and(|number| !duplicate_ids.contains(&json!(number))) {
        result.duplicate_of = None;
    }
    if [&result.scope_reason, &result.cost_reason, &result.next_step]
        .iter()
        .any(|s| s.trim().is_empty() || s.len() > 6000)
    {
        return Err("Проверка находки вернула неполное обоснование.".into());
    }
    Ok((result, thread))
}
