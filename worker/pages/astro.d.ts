declare module "*.astro" {
  const component: import("@astrojs/runtime/server").AstroComponentFactory;
  export default component;
}
