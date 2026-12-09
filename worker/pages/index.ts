import { createRenderer } from "@astrojs/runtime";

import JoinPage from "./JoinPage.astro";
import OutcomePage from "./OutcomePage.astro";
import SetupPage from "./SetupPage.astro";
import SignedInPage from "./SignedInPage.astro";
import SignInPage from "./SignInPage.astro";
import type { JoinPageProps, OutcomePageProps, SetupPageProps, SignedInPageProps, SignInPageProps } from "./types";

export { STYLE } from "./style";

const { renderToString } = createRenderer({ clientDirectives: new Map() });

export const renderSetupPage = (props: SetupPageProps): Promise<string> => renderToString(SetupPage, { props });

export const renderOutcomePage = (props: OutcomePageProps): Promise<string> => renderToString(OutcomePage, { props });

export const renderSignInPage = (props: SignInPageProps): Promise<string> => renderToString(SignInPage, { props });

export const renderSignedInPage = (props: SignedInPageProps): Promise<string> => renderToString(SignedInPage, { props });

export const renderJoinPage = (props: JoinPageProps): Promise<string> => renderToString(JoinPage, { props });
