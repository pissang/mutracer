//! Keep the event loop responsive while processing a user-requested render.
//! An unfocused window can otherwise have even short GPU polls coalesced.
use objc2::{
    rc::Retained,
    runtime::{NSObjectProtocol, ProtocolObject},
};
use objc2_foundation::{NSActivityOptions, NSProcessInfo, ns_string};

pub(super) struct RenderActivity {
    token: Retained<ProtocolObject<dyn NSObjectProtocol>>,
    interactive: bool,
}

fn options(interactive: bool) -> NSActivityOptions {
    if interactive {
        NSActivityOptions::UserInteractive - NSActivityOptions::IdleSystemSleepDisabled
    } else {
        NSActivityOptions::UserInitiatedAllowingIdleSystemSleep
    }
}

impl RenderActivity {
    pub(super) fn sync(active: &mut Option<Self>, rendering: bool, interactive: bool) {
        if !rendering {
            *active = None;
        } else if active.as_ref().is_none_or(|a| a.interactive != interactive) {
            let token = NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                options(interactive),
                ns_string!("Rendering the viewport"),
            );
            *active = Some(Self { token, interactive });
        }
    }
}

impl Drop for RenderActivity {
    fn drop(&mut self) {
        // SAFETY: only beginActivity creates this token, owned until this drop.
        unsafe { NSProcessInfo::processInfo().endActivity(&self.token) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_interaction_requests_precise_timers_and_both_allow_sleep() {
        for interactive in [false, true] {
            let flags = options(interactive);
            assert!(!flags.intersects(
                NSActivityOptions::IdleSystemSleepDisabled
                    | NSActivityOptions::IdleDisplaySleepDisabled
            ));
            assert_eq!(
                flags.contains(NSActivityOptions::LatencyCritical),
                interactive
            );
        }
    }
}
