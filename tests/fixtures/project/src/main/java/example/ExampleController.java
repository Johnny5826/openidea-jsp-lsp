package example;

public class ExampleController {
    public String page(Object model) {
        model.addAttribute("account", new Account());
        return "example";
    }
}
