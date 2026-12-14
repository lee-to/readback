use crate::agent::{Codex, CommandOutput, Result};
use crate::review::{Anchor, Check, Review, Source, WorkspaceMode};
use serde::Serialize;
use serde_json::json;
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    time::Duration,
};
use uuid::Uuid;

const NULL_DEVICE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

pub struct Workspace {
    codex: Option<Codex<'static>>,
    scratch: PathBuf,
}

#[derive(Debug, Serialize)]
pub struct Branches {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    pub current: Option<String>,
    pub default_target: Option<String>,
    pub refs: Vec<String>,
}

pub struct ReviewWorkspace {
    pub worktree: PathBuf,
    pub base: String,
    pub head: String,
}

impl Workspace {
    pub fn open(repository: &Path, scratch: &Path) -> Result<Self> {
        Ok(Self {
            codex: if env::var_os("READBACK_BB_REVIEW").is_some() { None } else { Some(Codex::start(repository)?) },
            scratch: scratch.to_owned(),
        })
    }

    fn git(&mut self, cwd: &Path, args: &[&str], index: Option<&Path>) -> Result<String> {
        let hooks_config = format!("core.hooksPath={NULL_DEVICE}");
        let mut command = vec![
            "git",
            "-c",
            &hooks_config,
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.quotePath=false",
            "-c",
            "commit.gpgSign=false",
        ];
        command.extend_from_slice(args);
        let variables = json!({
            "GIT_INDEX_FILE":index, "GIT_DIR":null, "GIT_WORK_TREE":null, "GIT_COMMON_DIR":null,
            "GIT_CONFIG_COUNT":null, "GIT_CONFIG_PARAMETERS":null, "GIT_EXTERNAL_DIFF":null,
            "GIT_TERMINAL_PROMPT":"0", "GIT_ALLOW_PROTOCOL":"file:https:ssh",
        });
        let output = if let Some(codex) = &mut self.codex {
            codex.exec(cwd, &command, json!({"type":"dangerFullAccess"}), variables, 60, 256 * 1024)?
        } else {
            let mut git = Command::new("git");
            git.current_dir(cwd).args(&command[1..]);
            for (key, value) in variables.as_object().expect("Git environment") {
                if let Some(value) = value.as_str() { git.env(key, value); } else { git.env_remove(key); }
            }
            crate::agent::local_process(git, String::new(), Duration::from_secs(60), 256 * 1024, None)?
        };
        if output.code != 0 {
            let detail = if output.stderr.trim().is_empty() {
                output.stdout
            } else {
                output.stderr
            };
            return Err(format!(
                "Git: {}",
                detail.trim().chars().take(1200).collect::<String>()
            ));
        }
        Ok(output.stdout)
    }

    pub fn repository(&mut self, chosen: &Path) -> Result<PathBuf> {
        let top = self.git(chosen, &["rev-parse", "--show-toplevel"], None)?;
        fs::canonicalize(top.trim_end_matches(['\r', '\n']))
            .map_err(|error| format!("Корень Git-репозитория недоступен: {error}"))
    }

    pub fn refresh_branches(&mut self, repository: &Path) -> Result<Branches> {
        let remotes = self.git(repository, &["remote"], None)?;
        let mut failed = Vec::new();
        for remote in remotes.lines() {
            let refspec = format!("+refs/heads/*:refs/remotes/{remote}/*");
            if self.git(repository, &["fetch", "--no-prune", "--no-tags", "--no-recurse-submodules",
                "--no-write-fetch-head", "--refmap=", "--", remote, &refspec], None).is_err() {
                failed.push(remote);
            }
        }
        let mut branches = self.branches(repository)?;
        branches.warning = if remotes.trim().is_empty() {
            Some("Для проекта не настроен Git-сервер. Показаны локально известные ветки.".into())
        } else if !failed.is_empty() {
            Some(format!("Не удалось обновить ветки с {}. Проверьте подключение и доступ к Git-серверу. Показаны доступные локально ветки.", failed.join(", ")))
        } else { None };
        Ok(branches)
    }

    pub fn branches(&mut self, repository: &Path) -> Result<Branches> {
        let current = self.current_branch(repository);
        let refs: Vec<String> = self
            .git(
                repository,
                &[
                    "for-each-ref",
                    "--format=%(refname)",
                    "refs/heads/",
                    "refs/remotes/",
                ],
                None,
            )?
            .lines()
            .filter(|reference| {
                !reference.starts_with("refs/remotes/") || !reference.ends_with("/HEAD")
            })
            .map(str::to_owned)
            .collect();
        if refs.is_empty()
            && self
                .git(
                    repository,
                    &["rev-parse", "--verify", "HEAD^{commit}"],
                    None,
                )
                .is_err()
        {
            return Err("В репозитории пока нет коммитов для ревью.".into());
        }
        let default_target = self
            .git(
                repository,
                &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
                None,
            )
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|reference| refs.contains(reference))
            .or_else(|| {
                [
                    "refs/heads/main",
                    "refs/heads/master",
                    "refs/remotes/origin/main",
                    "refs/remotes/origin/master",
                ]
                .into_iter()
                .find(|reference| refs.iter().any(|entry| entry == reference))
                .map(str::to_owned)
            });
        Ok(Branches {
            warning: None,
            current,
            default_target,
            refs,
        })
    }

    fn current_branch(&mut self, repository: &Path) -> Option<String> {
        self.git(repository, &["symbolic-ref", "--quiet", "HEAD"], None)
            .ok()
            .map(|reference| reference.trim().to_owned())
    }

    pub fn setup(
        &mut self,
        repository: &Path,
        id: &str,
        mode: WorkspaceMode,
        source: Option<&str>,
        target: Option<&str>,
    ) -> Result<ReviewWorkspace> {
        let branches = self.branches(repository)?;
        if mode == WorkspaceMode::Local && source != branches.current.as_deref() {
            return Err("Рабочая папка относится к текущей ветке. Для другой ветки выберите «Коммиты ветки» или Worktree.".into());
        }
        if source.is_none() && branches.current.is_some() {
            return Err("Выберите исходную ветку из списка.".into());
        }
        for reference in source.into_iter().chain(target) {
            if !branches.refs.iter().any(|candidate| candidate == reference) {
                return Err("Выбранная ветка недоступна. Обновите список веток.".into());
            }
        }
        if target.is_some() && source == target {
            return Err("Исходная и целевая ветки должны отличаться.".into());
        }
        let head_ref = format!("{}^{{commit}}", source.unwrap_or("HEAD"));
        let head =
            Self::object(self.git(repository, &["rev-parse", "--verify", &head_ref], None)?)?;
        let base = match target {
            Some(reference) => {
                Self::object(self.git(repository, &["merge-base", &head, reference], None)?)?
            }
            None if mode == WorkspaceMode::Commits => {
                let line = self.git(repository, &["rev-list", "--parents", "-n", "1", &head], None)?;
                match line.split_whitespace().nth(1) {
                    Some(parent) => Self::object(parent.to_owned())?,
                    None => Self::object(self.git(repository, &["hash-object", "-w", "-t", "tree", NULL_DEVICE], None)?)?,
                }
            }
            None => head.clone(),
        };
        let worktree = if mode != WorkspaceMode::Worktree {
            repository.to_owned()
        } else {
            let directory = self.scratch.join("worktrees");
            fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
            let worktree = directory.join(id);
            let path = worktree
                .to_str()
                .ok_or("Путь к рабочей копии должен быть UTF-8.")?;
            self.git(
                repository,
                &["worktree", "add", "--detach", "--", path, &head],
                None,
            )?;
            worktree
        };
        Ok(ReviewWorkspace {
            worktree,
            base,
            head,
        })
    }

    pub fn verify_checkout(&mut self, review: &Review) -> Result<String> {
        let head = if review.mode == WorkspaceMode::Commits {
            let source = review.source_branch.as_deref().unwrap_or(review.head());
            Self::object(self.git(&review.repository, &["rev-parse", "--verify", &format!("{source}^{{commit}}")], None)
                .map_err(|_| "Выбранная ветка или коммит больше не доступны в локальном Git.")?)?
        } else {
            Self::object(self.git(&review.worktree, &["rev-parse", "HEAD"], None)?)?
        };
        if review.mode == WorkspaceMode::Local
            && self.current_branch(&review.worktree) != review.source_branch
        {
            return Err("Локальная ветка переключена. Вернитесь к ветке этой сессии ревью.".into());
        }
        if head != review.head() {
            self.git(&review.worktree, &["merge-base", "--is-ancestor", review.head(), &head], None)
                .map_err(|_| "История рабочей копии разошлась с исходной версией. Откройте новую сессию ревью.")?;
        }
        Ok(head)
    }

    pub fn snapshot(&mut self, review: &Review) -> Result<String> {
        let head = self.verify_checkout(review)?;
        let scope = review.scope.as_deref();
        if review.mode == WorkspaceMode::Commits {
            let tree = Self::object(self.git(&review.repository, &["rev-parse", "--verify", &format!("{head}^{{tree}}")], None)?)?;
            return self.scoped_tree(&review.repository, &tree, scope);
        }
        let index = self.scratch.join(format!("index-{}", Uuid::new_v4()));
        let worktree = &review.worktree;
        let pathspec = scope.map(Self::scope_pathspec).transpose()?;
        let stage = match scope {
            Some(path) => worktree.join(path).symlink_metadata().is_ok()
                || self.subtree(worktree, &head, path)?.is_some(),
            None => true,
        };
        let result = (|| {
            self.git(worktree, &["read-tree", &head], Some(&index))?;
            if stage {
                self.git(worktree, &["add", "--all", "--", pathspec.as_deref().unwrap_or(".")], Some(&index))?;
            }
            Self::object(self.git(worktree, &["write-tree"], Some(&index))?)
        })();
        let _ = fs::remove_file(index);
        self.scoped_tree(worktree, &result?, scope)
    }

    fn git_scope(scope: &Path) -> Result<String> {
        let segments = scope.components().map(|component| component.as_os_str().to_str())
            .collect::<Option<Vec<_>>>().ok_or("Путь области ревью должен быть UTF-8.")?;
        Ok(segments.join("/"))
    }

    fn scope_pathspec(scope: &Path) -> Result<String> {
        let path = Self::git_scope(scope)?;
        Ok(format!(":(top,literal){path}"))
    }

    fn subtree(&mut self, cwd: &Path, snapshot: &str, scope: &Path) -> Result<Option<String>> {
        let pathspec = Self::scope_pathspec(scope)?;
        let entry = self.git(cwd, &["ls-tree", "--full-tree", "-z", snapshot, "--", &pathspec], None)?;
        let object = entry.split_once('\t')
            .and_then(|(metadata, _)| metadata.strip_prefix("040000 tree "));
        object.map(|id| Self::object(id.to_owned())).transpose()
    }

    pub fn scoped_tree(&mut self, cwd: &Path, snapshot: &str, scope: Option<&Path>) -> Result<String> {
        let Some(scope) = scope else { return Ok(snapshot.into()); };
        let subtree = self.subtree(cwd, snapshot, scope)?;
        let index = self.scratch.join(format!("index-{}", Uuid::new_v4()));
        let result = (|| {
            self.git(cwd, &["read-tree", "--empty"], Some(&index))?;
            if let Some(subtree) = subtree {
                let prefix = format!("--prefix={}/", Self::git_scope(scope)?);
                self.git(cwd, &["read-tree", &prefix, &subtree], Some(&index))?;
            }
            Self::object(self.git(cwd, &["write-tree"], Some(&index))?)
        })();
        let _ = fs::remove_file(index);
        result
    }

    pub fn has_working_changes(&mut self, review: &Review, tree: &str) -> Result<bool> {
        if review.mode == WorkspaceMode::Commits { return Ok(false); }
        let head_ref = "HEAD^{tree}";
        let head_tree = Self::object(self.git(
            &review.worktree,
            &["rev-parse", "--verify", head_ref],
            None,
        )?)?;
        Ok(self.scoped_tree(&review.worktree, &head_tree, review.scope.as_deref())? != tree)
    }

    pub fn retain(&mut self, review: &Review, id: &str, tree: &str) -> Result<()> {
        let reference = format!("refs/readback/reviews/{}/{}", review.id, id);
        self.git(&review.repository, &["update-ref", &reference, tree], None)?;
        Ok(())
    }

    pub fn discard(&mut self, review: &Review) -> Result<()> {
        if !Uuid::parse_str(&review.id).is_ok_and(|id| id.to_string() == review.id) {
            return Err("Не удалось проверить идентификатор сессии ревью.".into());
        }
        if review.mode == WorkspaceMode::Worktree {
            let expected = self.scratch.join("worktrees").join(&review.id);
            if review.worktree != expected || expected == review.repository {
                return Err("Рабочая копия не принадлежит этой сессии Readback.".into());
            }
            if expected
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.file_type().is_symlink())
            {
                return Err("Рабочая копия была заменена ссылкой. Удаление остановлено.".into());
            }
            let canonical = fs::canonicalize(&expected).unwrap_or_else(|_| {
                fs::canonicalize(self.scratch.join("worktrees"))
                    .map(|parent| parent.join(&review.id))
                    .unwrap_or(expected.clone())
            });
            let listing = self.git(
                &review.repository,
                &["worktree", "list", "--porcelain", "-z"],
                None,
            )?;
            let registered = listing
                .split('\0')
                .filter_map(|entry| entry.strip_prefix("worktree "))
                .any(|path| Path::new(path) == canonical || Path::new(path) == expected);
            if registered {
                let path = expected
                    .to_str()
                    .ok_or("Путь worktree должен быть UTF-8.")?;
                self.git(
                    &review.repository,
                    &["worktree", "remove", "--force", "--", path],
                    None,
                )?;
            } else if expected.try_exists().map_err(|error| error.to_string())? {
                return Err("Git не распознал рабочую копию. Сессия сохранена.".into());
            }
        }
        let prefix = format!("refs/readback/reviews/{}/", review.id);
        let refs = self.git(
            &review.repository,
            &["for-each-ref", "--format=%(refname)", &prefix],
            None,
        )?;
        for reference in refs
            .lines()
            .filter(|reference| reference.starts_with(&prefix))
        {
            self.git(&review.repository, &["update-ref", "-d", reference], None)?;
        }
        Ok(())
    }

    pub fn files(&mut self, cwd: &Path, base: &str, tree: &str) -> Result<Vec<String>> {
        let names = self.git(
            cwd,
            &[
                "diff",
                "--no-ext-diff",
                "--name-only",
                "--no-renames",
                "-z",
                base,
                tree,
            ],
            None,
        )?;
        Ok(names
            .split('\0')
            .filter(|entry| !entry.is_empty())
            .map(str::to_owned)
            .collect())
    }

    pub fn verify(&mut self, cwd: &Path, tree: &str, anchor: &Anchor) -> Source {
        let mut source = Source {
            anchor: anchor.clone(),
            first_line: 0,
            excerpt: String::new(),
            verified: false,
        };
        if !anchor.is_safe() {
            return source;
        }
        let object = format!("{}:{}", tree, anchor.path);
        let Ok(kind) = self.git(cwd, &["cat-file", "-t", &object], None) else {
            return source;
        };
        if kind.trim() != "blob" {
            return source;
        }
        let Ok(size) = self.git(cwd, &["cat-file", "-s", &object], None) else {
            return source;
        };
        if !matches!(size.trim().parse::<usize>(), Ok(bytes) if bytes <= 128 * 1024) {
            return source;
        }
        let Ok(text) = self.git(cwd, &["cat-file", "blob", &object], None) else {
            return source;
        };
        if text.contains(['\0', '\u{fffd}'])
            || text.lines().nth((anchor.line - 1) as usize).is_none()
        {
            return source;
        }
        source.first_line = anchor.line.saturating_sub(3).max(1);
        source.excerpt = text
            .lines()
            .skip((source.first_line - 1) as usize)
            .take(7)
            .map(|line| line.chars().take(500).collect::<String>())
            .collect::<Vec<_>>()
            .join("\n");
        source.verified = true;
        source
    }

    pub fn check(&mut self, review: &Review, local: bool) -> Result<Check> {
        if review.mode == WorkspaceMode::Commits {
            return Err("Для запуска команды нужна рабочая папка выбранной ветки или Worktree.".into());
        }
        let command = shell_words::split(&review.check_command)
            .map_err(|error| format!("Не удалось разобрать команду проверки: {error}"))?;
        if command.is_empty() {
            return Err("Укажите команду проверки при создании ревью.".into());
        }
        let args: Vec<_> = command.iter().map(String::as_str).collect();
        let cwd = review.session_path(&review.worktree);
        let CommandOutput { code, stdout, stderr } = if let Some(codex) = &mut self.codex {
            codex.exec(
                &cwd, &args,
                json!({"type": if local { "dangerFullAccess" } else { "readOnly" }}),
                json!({"GIT_TERMINAL_PROMPT":"0"}), 180, 32 * 1024,
            )?
        } else {
            if !local {
                return Err("Из bb команду проверки можно запустить локально в рабочей папке.".into());
            }
            let mut cmd = Command::new(args[0]);
            cmd.current_dir(&cwd).args(&args[1..]).env("GIT_TERMINAL_PROMPT", "0");
            crate::agent::local_process(cmd, String::new(), Duration::from_secs(180), 32 * 1024, None)?
        };
        Ok(Check {
            command: review.check_command.clone(),
            local,
            exit_code: code,
            stdout,
            stderr,
        })
    }

    fn object(raw: String) -> Result<String> {
        let id = raw.trim();
        if !matches!(id.len(), 40 | 64) || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Git вернул некорректный идентификатор объекта.".into());
        }
        Ok(id.to_owned())
    }
}
