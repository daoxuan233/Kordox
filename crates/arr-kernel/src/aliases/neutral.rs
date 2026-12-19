use std::collections::BTreeSet;

use super::model::{Alias, AliasConfig, Node, SeatMode};

impl AliasConfig {
    pub(super) fn node_supports_alias(&self, node: &Node, alias: &Alias) -> bool {
        alias.enabled
            && node.providers.contains(&alias.provider)
            && self.executables.get(&alias.executable).is_some_and(|exe| {
                exe.enabled
                    && exe.supports_providers.contains(&alias.provider)
                    && if node.runner == "local" {
                        exe.local_enabled
                    } else {
                        node.agents.contains(&alias.executable)
                    }
            })
    }

    pub(super) fn serves_any_alias(&self, node: &Node) -> bool {
        self.aliases.values().any(|alias| {
            self.node_supports_alias(node, alias)
                && self.efforts.iter().any(|e| alias.efforts.contains_key(e))
        })
    }

    // Rebuild from the catalog, not the previous role lists: the runtime overlay
    // adds devices and custom drivers after the standalone document is loaded.
    pub(crate) fn expand_neutral_seats(&mut self) {
        if self.routing.seat_mode != SeatMode::Neutral {
            return;
        }
        let mut providers = BTreeSet::new();
        let mut aliases = Vec::new();
        for (id, alias) in &self.aliases {
            if alias.enabled
                && self
                    .executables
                    .get(&alias.executable)
                    .is_some_and(|e| e.enabled)
            {
                providers.insert(alias.provider.clone());
                aliases.push(id.clone());
            }
        }
        let providers = providers.into_iter().collect();
        let nodes = self
            .nodes
            .iter()
            .filter(|(_, node)| {
                node.enabled
                    && self.runners.get(&node.runner).is_some_and(|r| r.enabled)
                    && self.serves_any_alias(node)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for role in self.roles.values_mut() {
            role.providers.clone_from(&providers);
            role.aliases.clone_from(&aliases);
            role.nodes.clone_from(&nodes);
            role.efforts.clone_from(&self.efforts);
        }
    }
}
