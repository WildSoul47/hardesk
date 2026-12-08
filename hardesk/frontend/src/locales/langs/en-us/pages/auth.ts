// Native auth messages (en) — typed against the zh-cn module (missing keys = type errors).
import zhAuth from '../../zh-cn/pages/auth';

const auth: typeof zhAuth = {
  login: {
    title: 'Sign in to your workspace',
    intro: 'Use your Hardesk account to enter the workspace.',
    email: 'Email',
    password: 'Password',
    submit: 'Sign in',
    failed: 'Incorrect email or password.',
    noRegister: 'Registration is closed. No account? Ask your instance admin for an invite.'
  },
  invite: {
    title: 'Accept project invite',
    intro: 'Set your display name and password to activate the account.',
    name: 'Display name',
    nameRequired: 'Please enter a display name.',
    password: 'Set password',
    passwordHint: 'At least 8 characters.',
    passwordShort: 'Password must be at least 8 characters.',
    confirm: 'Confirm password',
    mismatch: 'Passwords do not match.',
    submit: 'Accept invite',
    missingToken: 'Invalid invite link: token missing.',
    backLogin: 'Back to sign in',
    successTitle: 'Invite accepted',
    successBody: 'Your account is activated. Sign in with the invited email and the new password.',
    toLogin: 'Go to sign in'
  },
  shell: {
    loading: 'Checking your session…',
    loadFailed: 'Could not load your session',
    toLogin: 'Sign in',
    roleAdmin: 'Instance Admin',
    roleApprover: 'Project Approver',
    roleMember: 'Project Member',
    logout: 'Sign out',
    currentProject: 'Current project',
    noProjectAccess: 'You do not have access to this project. Contact your instance administrator.'
  },
  lock: {
    approve: "You can review the details. Sign-off and rejection are handled by this project's approvers."
  },
  members: {
    title: 'Project Members',
    lead: 'Manage who can access "{project}" and who can sign off for this project.',
    hint: '"Can approve" only adds sign-off rights for this project — not member management, model credentials, or system settings.',
    inviteBtn: 'Invite member',
    current: 'Members',
    empty: 'No members yet.',
    noProject: 'Your account has no projects to manage.',
    you: 'You',
    roleOf: "{name}'s role in this project",
    roleMember: 'Member',
    roleApprover: 'Can approve',
    roleNone: 'Remove',
    roleUpdated: "Updated {name}'s role in this project.",
    removedToast: 'Removed {name} from this project.',
    denyTitle: 'No access',
    denyBody: 'Member management requires instance admin rights.',
    inviteTitle: 'Invite project member',
    inviteEmail: 'Invitee email',
    inviteEmailPh: 'name@example.com',
    inviteRole: 'Role in this project',
    inviteRoleMember: 'Member · view and file tasks',
    inviteRoleApprover: 'Can approve · also signs off for this project',
    inviteNote: 'Generates a one-time invite link to send directly to the invitee; valid for 24 hours, single use.',
    inviteSubmit: 'Generate invite link',
    linkTitle: 'Invite link generated',
    linkLabel: 'Invite link',
    linkNote: 'Send the link to the invitee. It expires in 24 hours and works once; it cannot be shown again after closing, so copy it now.',
    copy: 'Copy link',
    copied: 'Invite link copied',
    copyFailed: 'Copy failed — select the link text and copy it manually.',
    sessionInvites: 'Invites generated this session',
    sessionNote: 'Links generated in this session (the token is delivered only once; refreshing loses them).'
  }
};

export default auth;
