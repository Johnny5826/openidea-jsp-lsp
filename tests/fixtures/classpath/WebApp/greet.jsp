<%@ page contentType="text/html;charset=UTF-8" import="example.Greeter,example.Widget"%>
<%!
    public String label(Greeter g) {
        Widget w = Widget.create();
        return g.greet("x") + w.bump(1);
    }
%>
<%
    Greeter greeter = Greeter.of("jsp");
    String msg = greeter.greet("world");
%>
<div><%= msg %></div>
