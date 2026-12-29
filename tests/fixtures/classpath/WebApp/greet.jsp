<%@ page contentType="text/html;charset=UTF-8" import="example.Greeter,example.Widget,example.Extra,example.EclipseThing,example.AntThing,example.IdeaThing,example.MavenTool,example.MavenBase"%>
<%!
    public String label(Greeter g) {
        Widget w = Widget.create();
        return g.greet("x") + w.bump(1);
    }
%>
<%
    Greeter greeter = Greeter.of("jsp");
    String msg = greeter.greet("world");
    String tags = Extra.tag() + EclipseThing.tag() + AntThing.tag() + IdeaThing.tag() + MavenTool.tag() + MavenBase.tag();
%>
<div><%= msg %><%= tags %></div>
