use crate::review::{Anchor, Source};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub const CRITERIA: &str = "Просмотри diff, чтобы заметить внесённые изменения вне задачи. Если добавленный фрагмент не нужен текущему ТЗ или совместимости, отнеси его к Scope и предложи убрать этот фрагмент. Для остальных категорий назови фрагмент diff, который создал или усугубил проблему в рамках задачи, и практическое последствие. DRY: где из-за diff одно бизнес-правило теперь надо поддерживать в двух местах; приведи обе строки. YAGNI: какая добавленная возможность или абстракция не имеет текущего потребителя и требования. KISS: где добавленная косвенность или ветвление усложняет нужное поведение. Запахи кода: какой внесённый побочный эффект, связь или смешение ответственности имеет конкретное последствие. Существующий запах кода, сходство, длина метода или необычный стиль не дают основания для попутного рефакторинга.";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, JsonSchema, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Scope,
    Dry,
    Yagni,
    Kiss,
    Smell,
}

impl Category {
    pub fn label(self) -> &'static str {
        match self {
            Self::Scope => "Границы ТЗ",
            Self::Dry => "DRY",
            Self::Yagni => "YAGNI",
            Self::Kiss => "KISS",
            Self::Smell => "Запах кода",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Finding {
    pub category: Category,
    pub block: String,
    pub observation: String,
    pub consequence: String,
    pub anchors: Vec<Anchor>,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    category: Category,
    reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Quality {
    pub findings: Vec<Finding>,
    limits: Vec<Limit>,
}

impl Quality {
    pub fn verify(&mut self, sources: &[Source], changed: &[String]) {
        self.findings.retain(|finding| {
            let cited = &finding.anchors;
            let verified = cited
                .iter()
                .all(|a| sources.iter().any(|s| s.verified && s.anchor == *a));
            let touches_change = cited.iter().any(|a| changed.contains(&a.path));
            let supports_dry =
                finding.category != Category::Dry || cited.iter().any(|a| Some(a) != cited.first());
            if verified && touches_change && supports_dry {
                return true;
            }
            self.limits.push(Limit {
                category: finding.category,
                reason: format!(
                    "«{}» — недостаточно подтверждённых ссылок на изменённый код.",
                    finding.observation
                ),
            });
            false
        });
    }
}
